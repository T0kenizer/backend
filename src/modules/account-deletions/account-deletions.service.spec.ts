import type { AccountDeletionToken } from '@entities/tokens/account-deletion-token.entity';
import type { User } from '@entities/user.entity';
import type { EntityRepository } from '@mikro-orm/core';
import { TOKEN_TTL_MS } from '@modules/account-deletions/account-deletions.constants';
import { AccountDeletionsService } from '@modules/account-deletions/account-deletions.service';
import type { ConfigService } from '@modules/config/config.service';
import type { MailService } from '@modules/mail/mail.service';
import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { createHash } from 'crypto';

type CreatedToken = { user: User; tokenHash: string; expiresAt: Date };
type StoredToken = { user: User; expiresAt: Date; usedAt: Nullable<Date> };

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

describe(AccountDeletionsService.name, () => {
  let service: AccountDeletionsService;
  let em: { flush: jest.Mock };
  let tokenRepository: {
    getEntityManager: jest.Mock;
    nativeDelete: jest.Mock;
    create: jest.Mock<CreatedToken, [CreatedToken]>;
    findOne: jest.Mock<Promise<Nullable<StoredToken>>>;
  };
  let mailService: {
    sendAccountDeletion: jest.Mock<Promise<void>, [string, string]>;
    sendAccountDeleted: jest.Mock<Promise<void>, [string]>;
  };

  const makeUser = (overrides: Partial<User> = {}) =>
    ({
      uuid: 'user-uuid',
      email: 'user@example.com',
      username: 'player',
      displayName: 'Player One',
      googleId: 'google-123',
      password: 'hash',
      avatar: { uuid: 'file-uuid' },
      deletedAt: undefined,
      ...overrides,
    }) as unknown as User;

  const storedToken = (overrides: Partial<StoredToken> = {}): StoredToken => ({
    user: makeUser(),
    expiresAt: new Date(Date.now() + 60_000),
    usedAt: null,
    ...overrides,
  });

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    em = { flush: jest.fn().mockResolvedValue(undefined) };
    tokenRepository = {
      getEntityManager: jest.fn().mockReturnValue(em),
      nativeDelete: jest.fn().mockResolvedValue(0),
      create: jest.fn((data: CreatedToken) => data),
      findOne: jest.fn<Promise<Nullable<StoredToken>>, []>(),
    };
    mailService = {
      sendAccountDeletion: jest
        .fn<Promise<void>, [string, string]>()
        .mockResolvedValue(undefined),
      sendAccountDeleted: jest
        .fn<Promise<void>, [string]>()
        .mockResolvedValue(undefined),
    };

    service = new AccountDeletionsService(
      tokenRepository as unknown as EntityRepository<AccountDeletionToken>,
      mailService as unknown as MailService,
      {
        get: (key: string) =>
          key === 'FRONTEND_URL' ? 'https://tokenizer.fr' : undefined,
      } as unknown as ConfigService,
    );
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('requestDeletion', () => {
    it('should revoke the pending tokens before issuing a new one', async () => {
      const user = makeUser();

      await service.requestDeletion(user);

      expect(tokenRepository.nativeDelete).toHaveBeenCalledWith({
        user,
        usedAt: null,
      });
      expect(
        tokenRepository.nativeDelete.mock.invocationCallOrder[0],
      ).toBeLessThan(tokenRepository.create.mock.invocationCallOrder[0]);
    });

    it('should store only the hash of the token mailed in the link, for 1 hour', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-17T10:00:00Z') });
      const user = makeUser();

      await service.requestDeletion(user);

      const [email, url] = mailService.sendAccountDeletion.mock.calls[0];
      const rawToken = new URL(url).searchParams.get('token') ?? '';

      expect(email).toBe(user.email);
      expect(url).toBe(`https://tokenizer.fr/delete-account?token=${rawToken}`);
      expect(rawToken).toMatch(/^[0-9a-f]{64}$/);
      expect(tokenRepository.create).toHaveBeenCalledWith({
        user,
        tokenHash: sha256(rawToken),
        expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
      });
      expect(TOKEN_TTL_MS).toBe(60 * 60 * 1000);
    });

    it('should keep the token and log when the mail fails', async () => {
      mailService.sendAccountDeletion.mockRejectedValue(new Error('SMTP'));

      await expect(
        service.requestDeletion(makeUser()),
      ).resolves.toBeUndefined();

      expect(em.flush).toHaveBeenCalled();
      expect(Logger.prototype.error).toHaveBeenCalled();
    });
  });

  describe('validateToken', () => {
    it('should return the email of the token owner, looked up by hash', async () => {
      tokenRepository.findOne.mockResolvedValue(storedToken());

      await expect(service.validateToken('raw', makeUser())).resolves.toEqual({
        email: 'user@example.com',
      });
      expect(tokenRepository.findOne).toHaveBeenCalledWith(
        { tokenHash: sha256('raw'), usedAt: null },
        { populate: ['user'] },
      );
    });

    it('should reject an unknown or already used token', async () => {
      tokenRepository.findOne.mockResolvedValue(null);

      await expect(
        service.validateToken('raw', makeUser()),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('should reject an expired token', async () => {
      tokenRepository.findOne.mockResolvedValue(
        storedToken({ expiresAt: new Date(Date.now() - 1) }),
      );

      await expect(
        service.validateToken('raw', makeUser()),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('should reject the token of another account than the session', async () => {
      tokenRepository.findOne.mockResolvedValue(storedToken());

      await expect(
        service.validateToken('raw', makeUser({ uuid: 'someone-else' })),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('applyDeletion', () => {
    it('should anonymize the account and free its unique columns', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-17T10:00:00Z') });
      const token = storedToken();
      tokenRepository.findOne.mockResolvedValue(token);

      await service.applyDeletion('raw', makeUser());

      expect(token.user).toEqual(
        expect.objectContaining({
          deletedAt: new Date('2026-12-17T10:00:00Z'),
          username: 'deleted_user-uuid',
          email: 'deleted_user-uuid@deleted.invalid',
          googleId: undefined,
          password: undefined,
          displayName: undefined,
          avatar: undefined,
        }),
      );
      expect(token.usedAt).toEqual(new Date('2026-12-17T10:00:00Z'));
      expect(em.flush).toHaveBeenCalled();
    });

    it('should notify the original address, not the anonymized one', async () => {
      tokenRepository.findOne.mockResolvedValue(storedToken());

      await service.applyDeletion('raw', makeUser());

      expect(mailService.sendAccountDeleted).toHaveBeenCalledWith(
        'user@example.com',
      );
    });

    it('should still delete when the notice mail fails', async () => {
      const token = storedToken();
      tokenRepository.findOne.mockResolvedValue(token);
      mailService.sendAccountDeleted.mockRejectedValue(new Error('SMTP'));

      await expect(
        service.applyDeletion('raw', makeUser()),
      ).resolves.toBeUndefined();

      expect(token.user.deletedAt).toBeInstanceOf(Date);
      expect(Logger.prototype.error).toHaveBeenCalled();
    });

    it('should not delete anything with the token of another account', async () => {
      const token = storedToken();
      tokenRepository.findOne.mockResolvedValue(token);

      await expect(
        service.applyDeletion('raw', makeUser({ uuid: 'someone-else' })),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(token.user.deletedAt).toBeUndefined();
      expect(token.user.email).toBe('user@example.com');
      expect(em.flush).not.toHaveBeenCalled();
    });

    it('should not delete anything with an expired token', async () => {
      const token = storedToken({ expiresAt: new Date(Date.now() - 1) });
      tokenRepository.findOne.mockResolvedValue(token);

      await expect(
        service.applyDeletion('raw', makeUser()),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(token.user.deletedAt).toBeUndefined();
      expect(mailService.sendAccountDeleted).not.toHaveBeenCalled();
    });
  });
});
