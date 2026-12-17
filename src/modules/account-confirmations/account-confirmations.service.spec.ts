import type { AccountConfirmationToken } from '@entities/tokens/account-confirmation-token.entity';
import type { User } from '@entities/user.entity';
import type { EntityRepository } from '@mikro-orm/core';
import { TOKEN_TTL_MS } from '@modules/account-confirmations/account-confirmations.constants';
import { AccountConfirmationsService } from '@modules/account-confirmations/account-confirmations.service';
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

describe(AccountConfirmationsService.name, () => {
  let service: AccountConfirmationsService;
  let em: { flush: jest.Mock };
  let tokenRepository: {
    getEntityManager: jest.Mock;
    nativeDelete: jest.Mock;
    create: jest.Mock<CreatedToken, [CreatedToken]>;
    findOne: jest.Mock<Promise<Nullable<StoredToken>>>;
  };
  let userRepository: { findOne: jest.Mock<Promise<Nullable<User>>> };
  let mailService: {
    sendAccountConfirmation: jest.Mock<Promise<void>, [string, string]>;
    sendAccountConfirmed: jest.Mock<Promise<void>, [string]>;
  };

  const makeUser = (overrides: Partial<User> = {}) =>
    ({
      uuid: 'user-uuid',
      email: 'user@example.com',
      confirmedAt: undefined,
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
    userRepository = { findOne: jest.fn<Promise<Nullable<User>>, []>() };
    mailService = {
      sendAccountConfirmation: jest
        .fn<Promise<void>, [string, string]>()
        .mockResolvedValue(undefined),
      sendAccountConfirmed: jest
        .fn<Promise<void>, [string]>()
        .mockResolvedValue(undefined),
    };

    service = new AccountConfirmationsService(
      tokenRepository as unknown as EntityRepository<AccountConfirmationToken>,
      userRepository as unknown as EntityRepository<User>,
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

  describe('sendConfirmation', () => {
    it('should revoke the pending tokens before issuing a new one', async () => {
      const user = makeUser();

      await service.sendConfirmation(user);

      expect(tokenRepository.nativeDelete).toHaveBeenCalledWith({
        user,
        usedAt: null,
      });
      expect(
        tokenRepository.nativeDelete.mock.invocationCallOrder[0],
      ).toBeLessThan(tokenRepository.create.mock.invocationCallOrder[0]);
    });

    it('should store only the hash of the token mailed in the link, for 24 hours', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-17T10:00:00Z') });
      const user = makeUser();

      await service.sendConfirmation(user);

      const [email, url] = mailService.sendAccountConfirmation.mock.calls[0];
      const rawToken = new URL(url).searchParams.get('token') ?? '';

      expect(email).toBe(user.email);
      expect(url).toBe(
        `https://tokenizer.fr/confirm-account?token=${rawToken}`,
      );
      expect(rawToken).toMatch(/^[0-9a-f]{64}$/);
      expect(tokenRepository.create).toHaveBeenCalledWith({
        user,
        tokenHash: sha256(rawToken),
        expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
      });
      expect(TOKEN_TTL_MS).toBe(24 * 60 * 60 * 1000);
      expect(em.flush).toHaveBeenCalled();
    });

    it('should keep the token and log when the mail fails', async () => {
      mailService.sendAccountConfirmation.mockRejectedValue(new Error('SMTP'));

      await expect(
        service.sendConfirmation(makeUser()),
      ).resolves.toBeUndefined();

      expect(em.flush).toHaveBeenCalled();
      expect(Logger.prototype.error).toHaveBeenCalled();
    });
  });

  describe('requestConfirmation', () => {
    it('should stay silent for an unknown email', async () => {
      userRepository.findOne.mockResolvedValue(null);

      await expect(
        service.requestConfirmation('nobody@example.com'),
      ).resolves.toBeUndefined();

      expect(tokenRepository.create).not.toHaveBeenCalled();
      expect(mailService.sendAccountConfirmation).not.toHaveBeenCalled();
    });

    it('should stay silent for an account already confirmed', async () => {
      userRepository.findOne.mockResolvedValue(
        makeUser({ confirmedAt: new Date() }),
      );

      await service.requestConfirmation('user@example.com');

      expect(tokenRepository.create).not.toHaveBeenCalled();
      expect(mailService.sendAccountConfirmation).not.toHaveBeenCalled();
    });

    it('should send a confirmation to an unconfirmed account', async () => {
      const user = makeUser();
      userRepository.findOne.mockResolvedValue(user);

      await service.requestConfirmation(user.email);

      expect(userRepository.findOne).toHaveBeenCalledWith({
        email: user.email,
      });
      expect(mailService.sendAccountConfirmation).toHaveBeenCalledWith(
        user.email,
        expect.any(String),
      );
    });
  });

  describe('validateToken', () => {
    it('should return the email of the token owner, looked up by hash', async () => {
      tokenRepository.findOne.mockResolvedValue(storedToken());

      await expect(service.validateToken('raw')).resolves.toEqual({
        email: 'user@example.com',
      });
      expect(tokenRepository.findOne).toHaveBeenCalledWith(
        { tokenHash: sha256('raw'), usedAt: null },
        { populate: ['user'] },
      );
    });

    it('should reject an unknown or already used token', async () => {
      tokenRepository.findOne.mockResolvedValue(null);

      await expect(service.validateToken('raw')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('should reject an expired token', async () => {
      tokenRepository.findOne.mockResolvedValue(
        storedToken({ expiresAt: new Date(Date.now() - 1) }),
      );

      await expect(service.validateToken('raw')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('should accept the token without a session (right after signup)', async () => {
      tokenRepository.findOne.mockResolvedValue(storedToken());

      await expect(service.validateToken('raw', undefined)).resolves.toEqual({
        email: 'user@example.com',
      });
    });

    it('should reject the token of another user when logged in', async () => {
      tokenRepository.findOne.mockResolvedValue(storedToken());

      await expect(
        service.validateToken('raw', makeUser({ uuid: 'someone-else' })),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('applyConfirmation', () => {
    it('should confirm the account, mark the token used and notify', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-17T10:00:00Z') });
      const token = storedToken();
      tokenRepository.findOne.mockResolvedValue(token);

      await service.applyConfirmation('raw');

      expect(token.user.confirmedAt).toEqual(new Date('2026-12-17T10:00:00Z'));
      expect(token.usedAt).toEqual(new Date('2026-12-17T10:00:00Z'));
      expect(em.flush).toHaveBeenCalled();
      expect(mailService.sendAccountConfirmed).toHaveBeenCalledWith(
        'user@example.com',
      );
    });

    it('should still confirm when the notice mail fails', async () => {
      const token = storedToken();
      tokenRepository.findOne.mockResolvedValue(token);
      mailService.sendAccountConfirmed.mockRejectedValue(new Error('SMTP'));

      await expect(service.applyConfirmation('raw')).resolves.toBeUndefined();

      expect(token.user.confirmedAt).toBeInstanceOf(Date);
      expect(Logger.prototype.error).toHaveBeenCalled();
    });

    it('should not confirm anything with a token of another user', async () => {
      const token = storedToken();
      tokenRepository.findOne.mockResolvedValue(token);

      await expect(
        service.applyConfirmation('raw', makeUser({ uuid: 'someone-else' })),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(token.user.confirmedAt).toBeUndefined();
      expect(em.flush).not.toHaveBeenCalled();
    });

    it('should not confirm anything with an expired token', async () => {
      const token = storedToken({ expiresAt: new Date(Date.now() - 1) });
      tokenRepository.findOne.mockResolvedValue(token);

      await expect(service.applyConfirmation('raw')).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(token.user.confirmedAt).toBeUndefined();
      expect(mailService.sendAccountConfirmed).not.toHaveBeenCalled();
    });
  });
});
