import {
  FieldBadRequestException,
  FieldConflictException,
} from '@/exceptions/field.exceptions';
import type { User } from '@entities/user.entity';
import type { EntityRepository } from '@mikro-orm/core';
import type { AccountConfirmationsService } from '@modules/account-confirmations/account-confirmations.service';
import type { FilesService } from '@modules/files/files.service';
import type { MailService } from '@modules/mail/mail.service';
import { UsersService } from '@modules/users/users.service';
import { Logger, NotFoundException } from '@nestjs/common';
import { FileStatus } from '@tokenizer/shared/types';
import bcrypt from 'bcrypt';

type Where = Record<string, unknown>;

describe(UsersService.name, () => {
  let service: UsersService;
  let em: { flush: jest.Mock };
  let usersRepository: {
    getEntityManager: jest.Mock;
    findOne: jest.Mock<Promise<Nullable<User>>, [Where, unknown?]>;
    create: jest.Mock<User, [Record<string, unknown>]>;
  };
  let mailService: {
    sendEmailChanged: jest.Mock<Promise<void>, [string, string]>;
    sendPasswordChanged: jest.Mock<Promise<void>, [string]>;
  };
  let accountConfirmationsService: {
    sendConfirmation: jest.Mock<Promise<void>, [User]>;
  };
  let filesService: {
    findFileByUuid: jest.Mock;
    create: jest.Mock;
  };

  const makeUser = (overrides: Record<string, unknown> = {}) =>
    ({
      uuid: 'user-uuid',
      username: 'player',
      email: 'user@example.com',
      password: undefined,
      confirmedAt: undefined,
      ...overrides,
    }) as unknown as User;

  /** Make findOne answer only for the given matcher, null otherwise. */
  const findOneReturns = (match: (where: Where) => boolean, user: User) =>
    usersRepository.findOne.mockImplementation((where: Where) =>
      Promise.resolve(match(where) ? user : null),
    );

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    em = { flush: jest.fn().mockResolvedValue(undefined) };
    usersRepository = {
      getEntityManager: jest.fn().mockReturnValue(em),
      findOne: jest
        .fn<Promise<Nullable<User>>, [Where, unknown?]>()
        .mockResolvedValue(null),
      create: jest.fn((data: Record<string, unknown>) => makeUser(data)),
    };
    mailService = {
      sendEmailChanged: jest
        .fn<Promise<void>, [string, string]>()
        .mockResolvedValue(undefined),
      sendPasswordChanged: jest
        .fn<Promise<void>, [string]>()
        .mockResolvedValue(undefined),
    };
    accountConfirmationsService = {
      sendConfirmation: jest
        .fn<Promise<void>, [User]>()
        .mockResolvedValue(undefined),
    };
    filesService = { findFileByUuid: jest.fn(), create: jest.fn() };

    service = new UsersService(
      usersRepository as unknown as EntityRepository<User>,
      mailService as unknown as MailService,
      accountConfirmationsService as unknown as AccountConfirmationsService,
      filesService as unknown as FilesService,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  describe('validateUser', () => {
    const hash = bcrypt.hashSync('S3cret!', 4);

    it('should look the user up by username or email', async () => {
      await service.validateUser('player', 'S3cret!');

      expect(usersRepository.findOne).toHaveBeenCalledWith({
        $or: [{ username: 'player' }, { email: 'player' }],
      });
    });

    it('should return the user when the password matches', async () => {
      const user = makeUser({ password: hash });
      usersRepository.findOne.mockResolvedValue(user);

      await expect(service.validateUser('player', 'S3cret!')).resolves.toBe(
        user,
      );
    });

    it('should return null on a wrong password', async () => {
      usersRepository.findOne.mockResolvedValue(makeUser({ password: hash }));

      await expect(service.validateUser('player', 'wrong')).resolves.toBeNull();
    });

    it('should return null for an unknown login', async () => {
      await expect(
        service.validateUser('nobody', 'S3cret!'),
      ).resolves.toBeNull();
    });

    it('should return null for a Google-only account (no password)', async () => {
      usersRepository.findOne.mockResolvedValue(makeUser());

      await expect(
        service.validateUser('player', 'S3cret!'),
      ).resolves.toBeNull();
    });
  });

  describe('getUserByUuid / findUserByUuid', () => {
    it('should throw when the user does not exist', async () => {
      await expect(service.getUserByUuid('missing')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('should not query the database for a malformed uuid', async () => {
      await expect(service.findUserByUuid('not-a-uuid')).resolves.toBeNull();

      expect(usersRepository.findOne).not.toHaveBeenCalled();
    });

    it('should populate the avatar for a well-formed uuid', async () => {
      const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';

      await service.findUserByUuid(uuid);

      expect(usersRepository.findOne).toHaveBeenCalledWith(
        { uuid },
        { populate: ['avatar'] },
      );
    });
  });

  describe('create', () => {
    const data = {
      username: 'player',
      email: 'user@example.com',
      password: 'S3cret!',
    };

    it('should refuse a banned username', async () => {
      await expect(
        service.create({ ...data, username: 'me' }),
      ).rejects.toBeInstanceOf(FieldBadRequestException);

      expect(usersRepository.create).not.toHaveBeenCalled();
    });

    it('should refuse a username already in use', async () => {
      findOneReturns((w) => w.username === 'player', makeUser());

      await expect(service.create(data)).rejects.toBeInstanceOf(
        FieldConflictException,
      );
    });

    it('should refuse an email already in use', async () => {
      findOneReturns((w) => w.email === 'user@example.com', makeUser());

      await expect(service.create(data)).rejects.toBeInstanceOf(
        FieldConflictException,
      );
    });

    it('should store a bcrypt hash, never the plain password', async () => {
      const user = await service.create(data);

      expect(user.password).not.toBe('S3cret!');
      expect(bcrypt.compareSync('S3cret!', user.password as string)).toBe(true);
      expect(em.flush).toHaveBeenCalled();
    });

    it('should send a confirmation to an unconfirmed account', async () => {
      const user = await service.create(data);

      expect(accountConfirmationsService.sendConfirmation).toHaveBeenCalledWith(
        user,
      );
    });

    it('should not send a confirmation to an account created confirmed', async () => {
      await service.create({ ...data, confirmedAt: new Date() });

      expect(
        accountConfirmationsService.sendConfirmation,
      ).not.toHaveBeenCalled();
    });
  });

  describe('findOrCreateFromGoogle', () => {
    const profile = {
      googleId: 'google-123',
      email: 'user@example.com',
      displayName: 'Jean Dupont',
    };

    it('should return the account already linked to the Google id', async () => {
      const linked = makeUser({ googleId: 'google-123' });
      findOneReturns((w) => w.googleId === 'google-123', linked);

      await expect(service.findOrCreateFromGoogle(profile)).resolves.toBe(
        linked,
      );
      expect(usersRepository.create).not.toHaveBeenCalled();
    });

    it('should link Google to an existing account with the same email', async () => {
      const existing = makeUser();
      findOneReturns((w) => w.email === 'user@example.com', existing);

      const user = await service.findOrCreateFromGoogle(profile);

      expect(user).toBe(existing);
      expect(user.googleId).toBe('google-123');
      expect(user.displayName).toBe('Jean Dupont');
      expect(em.flush).toHaveBeenCalled();
    });

    it('should keep the display name an existing account already has', async () => {
      const existing = makeUser({ displayName: 'Mine' });
      findOneReturns((w) => w.email === 'user@example.com', existing);

      await service.findOrCreateFromGoogle(profile);

      expect(existing.displayName).toBe('Mine');
    });

    it('should create a confirmed account with a slugified username', async () => {
      const user = await service.findOrCreateFromGoogle(profile);

      expect(usersRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          username: 'jean_dupont',
          email: 'user@example.com',
          googleId: 'google-123',
          confirmedAt: expect.any(Date) as Date,
        }),
      );
      expect(user.password).toBeUndefined();
    });

    it('should suffix the username until it is free', async () => {
      usersRepository.findOne.mockImplementation((where: Where) =>
        Promise.resolve(
          ['jean_dupont', 'jean_dupont_2'].includes(where.username as string)
            ? makeUser()
            : null,
        ),
      );

      await service.findOrCreateFromGoogle(profile);

      expect(usersRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'jean_dupont_3' }),
      );
    });

    it('should derive the username from the email when there is no name', async () => {
      await service.findOrCreateFromGoogle({
        googleId: 'google-123',
        email: 'me@example.com',
      });

      // "me" is banned, so the first free candidate is "me_2".
      expect(usersRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ username: 'me_2' }),
      );
    });

    it('should not fail the sign-up when the avatar import fails', async () => {
      jest.spyOn(global, 'fetch').mockRejectedValue(new Error('network down'));

      await expect(
        service.findOrCreateFromGoogle({
          ...profile,
          avatarUrl: 'https://lh3.googleusercontent.com/a/x=s96-c',
        }),
      ).resolves.toBeDefined();

      expect(Logger.prototype.warn).toHaveBeenCalled();
      expect(filesService.create).not.toHaveBeenCalled();
    });

    it('should ask Google for a bigger avatar', async () => {
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockRejectedValue(new Error('stop'));

      await service.findOrCreateFromGoogle({
        ...profile,
        avatarUrl: 'https://lh3.googleusercontent.com/a/x=s96-c',
      });

      expect(fetchSpy.mock.calls[0][0]).toBe(
        'https://lh3.googleusercontent.com/a/x=s512-c',
      );
    });
  });

  describe('partialUpdate', () => {
    it('should reset the confirmation and notify both addresses on an email change', async () => {
      const user = makeUser({ confirmedAt: new Date() });

      await service.partialUpdate(user, { email: 'new@example.com' });

      expect(user.email).toBe('new@example.com');
      expect(user.confirmedAt).toBeUndefined();
      expect(mailService.sendEmailChanged).toHaveBeenCalledWith(
        'user@example.com',
        'new@example.com',
      );
      expect(accountConfirmationsService.sendConfirmation).toHaveBeenCalledWith(
        user,
      );
    });

    it('should refuse an email already in use', async () => {
      findOneReturns((w) => w.email === 'taken@example.com', makeUser());
      const user = makeUser();

      await expect(
        service.partialUpdate(user, { email: 'taken@example.com' }),
      ).rejects.toBeInstanceOf(FieldConflictException);

      expect(user.email).toBe('user@example.com');
      expect(em.flush).not.toHaveBeenCalled();
    });

    it('should leave the confirmation alone when the email is unchanged', async () => {
      const confirmedAt = new Date();
      const user = makeUser({ confirmedAt });

      await service.partialUpdate(user, { email: 'user@example.com' });

      expect(user.confirmedAt).toBe(confirmedAt);
      expect(mailService.sendEmailChanged).not.toHaveBeenCalled();
    });

    it('should still send the confirmation when the change notice fails', async () => {
      mailService.sendEmailChanged.mockRejectedValue(new Error('SMTP'));
      const user = makeUser();

      await service.partialUpdate(user, { email: 'new@example.com' });

      expect(Logger.prototype.error).toHaveBeenCalled();
      expect(accountConfirmationsService.sendConfirmation).toHaveBeenCalled();
    });

    it('should clear the display name with null', async () => {
      const user = makeUser({ displayName: 'Old' });

      await service.partialUpdate(user, { displayName: null });

      expect(user.displayName).toBeUndefined();
    });

    it('should remove the avatar with null', async () => {
      const user = makeUser({ avatar: { uuid: 'file' } });

      await service.partialUpdate(user, { avatar: null });

      expect(user.avatar).toBeUndefined();
    });

    it('should refuse an avatar uploaded by someone else', async () => {
      filesService.findFileByUuid.mockResolvedValue({
        createdBy: { uuid: 'someone-else' },
        status: FileStatus.Ready,
      });

      await expect(
        service.partialUpdate(makeUser(), { avatar: 'file-uuid' }),
      ).rejects.toBeInstanceOf(FieldBadRequestException);
    });

    it('should refuse an avatar whose upload is not finished', async () => {
      filesService.findFileByUuid.mockResolvedValue({
        createdBy: { uuid: 'user-uuid' },
        status: FileStatus.Pending,
      });

      await expect(
        service.partialUpdate(makeUser(), { avatar: 'file-uuid' }),
      ).rejects.toBeInstanceOf(FieldBadRequestException);
    });

    it('should set an avatar the user uploaded and that is ready', async () => {
      const file = {
        createdBy: { uuid: 'user-uuid' },
        status: FileStatus.Ready,
      };
      filesService.findFileByUuid.mockResolvedValue(file);
      const user = makeUser();

      await service.partialUpdate(user, { avatar: 'file-uuid' });

      expect(user.avatar).toBeDefined();
      expect(em.flush).toHaveBeenCalled();
    });

    it('should never change the username', async () => {
      const user = makeUser();

      await service.partialUpdate(user, {
        username: 'hacker',
      } as unknown as Parameters<UsersService['partialUpdate']>[1]);

      expect(user.username).toBe('player');
    });
  });

  describe('updatePassword', () => {
    it('should hash the new password and stamp the change', async () => {
      const user = makeUser({ password: 'old-hash' });

      await service.updatePassword(user, 'N3wPassword!');

      expect(bcrypt.compareSync('N3wPassword!', user.password as string)).toBe(
        true,
      );
      expect(user.passwordChangedAt).toBeInstanceOf(Date);
      expect(em.flush).toHaveBeenCalled();
      expect(mailService.sendPasswordChanged).toHaveBeenCalledWith(
        'user@example.com',
      );
    });

    it('should keep the new password when the notice fails', async () => {
      mailService.sendPasswordChanged.mockRejectedValue(new Error('SMTP'));
      const user = makeUser();

      await expect(
        service.updatePassword(user, 'N3wPassword!'),
      ).resolves.toBeUndefined();

      expect(user.password).toBeDefined();
      expect(Logger.prototype.error).toHaveBeenCalled();
    });
  });
});
