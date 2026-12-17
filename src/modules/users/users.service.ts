import {
  FieldBadRequestException,
  FieldConflictException,
} from '@/exceptions/field.exceptions';
import { User } from '@entities/user.entity';
import { EntityRepository, ref, RequiredEntityData } from '@mikro-orm/core';
import { InjectRepository } from '@mikro-orm/nestjs';
import { AccountConfirmationsService } from '@modules/account-confirmations/account-confirmations.service';
import { FilesService } from '@modules/files/files.service';
import { MailService } from '@modules/mail/mail.service';
import * as Constants from '@modules/users/users.constants';
import * as Types from '@modules/users/users.types';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import {
  ALLOWED_MIME_TYPES,
  MAX_FILE_SIZE_BYTES,
} from '@tokenizer/shared/constants/files.constants';
import { FileStatus, PartialUpdateUserData } from '@tokenizer/shared/types';
import bcrypt from 'bcrypt';
import slugify from 'slugify';
import { z } from 'zod';

const HASH_ROUNDS = 10;

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @InjectRepository(User)
    private readonly usersRepository: EntityRepository<User>,
    private readonly mailService: MailService,
    private readonly accountConfirmationsService: AccountConfirmationsService,
    private readonly filesService: FilesService,
  ) {}

  public async validateUser(
    login: string,
    password: string,
  ): Promise<Nullable<User>> {
    const user = await this.usersRepository.findOne({
      $or: [{ username: login }, { email: login }],
    });

    if (
      !user?.password ||
      !UsersService.comparePassword(password, user.password)
    )
      return null;

    return user;
  }

  public async getUserByUuid(uuid: string): Promise<User> {
    const user = await this.usersRepository.findOne({ uuid });

    if (!user) throw new NotFoundException('User not found');

    return user;
  }

  public async findUserByUuid(uuid: string): Promise<Nullable<User>> {
    if (!z.uuid().safeParse(uuid).success) return null;

    return this.usersRepository.findOne({ uuid }, { populate: ['avatar'] });
  }

  public async findUsersByUuids(uuids: readonly string[]): Promise<User[]> {
    const valid = uuids.filter((uuid) => z.uuid().safeParse(uuid).success);
    if (!valid.length) return [];

    return this.usersRepository.find(
      { uuid: { $in: valid } },
      { populate: ['avatar'] },
    );
  }

  public async findOrCreateFromGoogle(
    data: Types.GoogleProfileData,
  ): Promise<User> {
    const em = this.usersRepository.getEntityManager();

    const byGoogleId = await this.usersRepository.findOne({
      googleId: data.googleId,
    });
    if (byGoogleId) return byGoogleId;

    const byEmail = await this.usersRepository.findOne({ email: data.email });
    if (byEmail) {
      byEmail.googleId = data.googleId;
      if (!byEmail.displayName && data.displayName)
        byEmail.displayName = data.displayName;
      await em.flush();
      return byEmail;
    }

    const username = await this.generateUniqueUsername(
      data.displayName ?? data.email.split('@')[0],
    );

    const user = this.usersRepository.create({
      username,
      email: data.email,
      displayName: data.displayName,
      googleId: data.googleId,
      // Google already vetted the address, so there is nothing left to confirm.
      confirmedAt: new Date(),
    });

    await em.flush();

    // Only imported at sign-up: a linked or returning account keeps its avatar.
    if (data.avatarUrl) await this.importGoogleAvatar(user, data.avatarUrl);

    return user;
  }

  private async importGoogleAvatar(user: User, url: string): Promise<void> {
    try {
      const response = await fetch(this.resizeGoogleAvatarUrl(url), {
        signal: AbortSignal.timeout(Constants.GOOGLE_AVATAR_FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);

      const mimetype = response.headers.get('content-type')?.split(';')[0];
      if (
        !mimetype ||
        !(ALLOWED_MIME_TYPES as readonly string[]).includes(mimetype)
      )
        throw new Error(`Unsupported content type ${mimetype}`);

      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_FILE_SIZE_BYTES)
        throw new Error(`Image too large (${buffer.length} bytes)`);

      const file = await this.filesService.create(
        {
          buffer,
          mimetype,
          size: buffer.length,
          originalname: 'google-avatar',
        } as Express.Multer.File,
        user,
      );

      user.avatar = ref(file);
      await this.usersRepository.getEntityManager().flush();
    } catch (error) {
      this.logger.warn(
        `Failed to import Google avatar for user ${user.uuid}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private resizeGoogleAvatarUrl(url: string): string {
    const size = `=s${Constants.GOOGLE_AVATAR_SIZE_PX}-c`;
    return url.replace(/=s\d+(-c)?$/, size);
  }

  private async generateUniqueUsername(seed: string): Promise<string> {
    const base =
      slugify(seed, { lower: true, strict: true, replacement: '_' }).slice(
        0,
        50,
      ) || 'user';

    let candidate = base;
    let suffix = 1;
    while (
      Constants.BANNED_USERNAMES.includes(candidate) ||
      (await this.usersRepository.findOne({ username: candidate }))
    ) {
      suffix += 1;
      candidate = `${base}_${suffix}`;
    }
    return candidate;
  }

  public async create(data: RequiredEntityData<User>): Promise<User> {
    if (Constants.BANNED_USERNAMES.includes(data.username))
      throw new FieldBadRequestException({
        username: `Username "${data.username}" is not allowed`,
      });

    const existingUser = await Promise.all([
      this.usersRepository.findOne({ username: data.username }),
      this.usersRepository.findOne({ email: data.email }),
    ]);

    if (existingUser[0])
      throw new FieldConflictException({
        username: `Username ${data.username} is already in use`,
      });
    if (existingUser[1])
      throw new FieldConflictException({
        email: `Email ${data.email} is already in use`,
      });

    const hashedPassword = UsersService.hashPassword(data.password as string);

    const em = this.usersRepository.getEntityManager();

    const user = this.usersRepository.create({
      ...data,
      password: hashedPassword,
    });

    await em.flush();

    if (!user.confirmedAt)
      await this.accountConfirmationsService.sendConfirmation(user);

    return user;
  }

  public async partialUpdate(
    user: User,
    data: PartialUpdateUserData,
  ): Promise<User> {
    const em = this.usersRepository.getEntityManager();

    const previousEmail = user.email;
    const emailChanged =
      data.email !== undefined && data.email !== previousEmail;

    if (emailChanged) {
      const existing = await this.usersRepository.findOne({
        email: data.email,
      });
      if (existing)
        throw new FieldConflictException({
          email: `Email ${data.email} is already in use`,
        });

      user.email = data.email as string;
      // The new address is unproven until its owner clicks the link.
      user.confirmedAt = undefined;
    }

    if (data.displayName !== undefined)
      user.displayName = data.displayName ?? undefined;

    if (data.avatar !== undefined) {
      if (data.avatar === null) {
        user.avatar = undefined;
      } else {
        const file = await this.filesService.findFileByUuid(data.avatar);

        if (!file || file.createdBy?.uuid !== user.uuid)
          throw new FieldBadRequestException({
            avatar: 'Avatar must reference a file uploaded by the user',
          });

        const status: FileStatus = file.status;
        if (status !== FileStatus.Ready)
          throw new FieldBadRequestException({
            avatar: 'Avatar file content is not ready',
          });

        user.avatar = ref(file);
      }
    }

    await em.flush();

    if (data.password !== undefined)
      await this.updatePassword(user, data.password);

    if (emailChanged) {
      try {
        await this.mailService.sendEmailChanged(previousEmail, user.email);
      } catch (error) {
        this.logger.error(
          `Failed to send email change notice to ${previousEmail}`,
          error instanceof Error ? error.stack : String(error),
        );
      }

      await this.accountConfirmationsService.sendConfirmation(user);
    }

    return user;
  }

  public async updatePassword(user: User, password: string): Promise<void> {
    const entityManager = this.usersRepository.getEntityManager();
    user.password = bcrypt.hashSync(password, HASH_ROUNDS);
    user.passwordChangedAt = new Date();
    await entityManager.flush();

    try {
      await this.mailService.sendPasswordChanged(user.email);
    } catch (error) {
      this.logger.error(
        `Failed to send password change notice to ${user.email}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private static hashPassword(password: string): string {
    return bcrypt.hashSync(password, HASH_ROUNDS);
  }

  private static comparePassword(password: string, hash: string): boolean {
    return bcrypt.compareSync(password, hash);
  }

  public async buildAvatarUrl(user: User): Promise<Nullable<string>> {
    if (!user.avatar) return null;

    const file = await user.avatar.load();
    if (!file) return null;

    return this.filesService.buildCachedSignedUrl(file);
  }
}
