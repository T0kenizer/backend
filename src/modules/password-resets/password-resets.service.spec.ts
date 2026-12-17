import type { PasswordResetToken } from '@entities/tokens/password-reset-token.entity';
import type { User } from '@entities/user.entity';
import type { EntityRepository } from '@mikro-orm/core';
import type { ConfigService } from '@modules/config/config.service';
import type { MailService } from '@modules/mail/mail.service';
import { TOKEN_TTL_MS } from '@modules/password-resets/password-resets.constants';
import { PasswordResetsService } from '@modules/password-resets/password-resets.service';
import type { UsersService } from '@modules/users/users.service';
import { BadRequestException, Logger, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';

type CreatedToken = { user: User; tokenHash: string; expiresAt: Date };

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

describe(PasswordResetsService.name, () => {
  let service: PasswordResetsService;
  let em: { flush: jest.Mock };
  let tokenRepository: {
    getEntityManager: jest.Mock;
    nativeDelete: jest.Mock;
    create: jest.Mock<CreatedToken, [CreatedToken]>;
    findOne: jest.Mock;
  };
  let userRepository: { findOne: jest.Mock };
  let mailService: {
    sendPasswordReset: jest.Mock<Promise<void>, [string, string]>;
  };
  let usersService: { updatePassword: jest.Mock };

  const user = {
    id: 1,
    email: 'user@example.com',
    password: 'hash',
  } as unknown as User;

  beforeEach(() => {
    em = { flush: jest.fn().mockResolvedValue(undefined) };
    tokenRepository = {
      getEntityManager: jest.fn().mockReturnValue(em),
      nativeDelete: jest.fn().mockResolvedValue(0),
      create: jest.fn((data: CreatedToken) => data),
      findOne: jest.fn(),
    };
    userRepository = { findOne: jest.fn() };
    mailService = {
      sendPasswordReset: jest
        .fn<Promise<void>, [string, string]>()
        .mockResolvedValue(undefined),
    };
    usersService = { updatePassword: jest.fn().mockResolvedValue(undefined) };

    service = new PasswordResetsService(
      tokenRepository as unknown as EntityRepository<PasswordResetToken>,
      userRepository as unknown as EntityRepository<User>,
      mailService as unknown as MailService,
      usersService as unknown as UsersService,
      {
        get: (key: string) =>
          key === 'FRONTEND_URL' ? 'https://tokenizer.fr' : undefined,
      } as unknown as ConfigService,
    );
  });

  afterEach(() => jest.useRealTimers());

  describe('requestReset', () => {
    it('should do nothing for an unknown email, without revealing it', async () => {
      userRepository.findOne.mockResolvedValue(null);

      await expect(
        service.requestReset('nobody@example.com'),
      ).resolves.toBeUndefined();

      expect(tokenRepository.create).not.toHaveBeenCalled();
      expect(mailService.sendPasswordReset).not.toHaveBeenCalled();
    });

    it('should do nothing for an account without a password (Google only)', async () => {
      userRepository.findOne.mockResolvedValue({ ...user, password: null });

      await service.requestReset(user.email);

      expect(tokenRepository.create).not.toHaveBeenCalled();
      expect(mailService.sendPasswordReset).not.toHaveBeenCalled();
    });

    it('should revoke the pending tokens before issuing a new one', async () => {
      userRepository.findOne.mockResolvedValue(user);

      await service.requestReset(user.email);

      expect(tokenRepository.nativeDelete).toHaveBeenCalledWith({
        user,
        usedAt: null,
      });
      expect(
        tokenRepository.nativeDelete.mock.invocationCallOrder[0],
      ).toBeLessThan(tokenRepository.create.mock.invocationCallOrder[0]);
    });

    it('should store only the hash of the token mailed in the reset link', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-17T10:00:00Z') });
      userRepository.findOne.mockResolvedValue(user);

      await service.requestReset(user.email);

      const [email, resetUrl] = mailService.sendPasswordReset.mock.calls[0];
      const rawToken = new URL(resetUrl).searchParams.get('token')!;

      expect(email).toBe(user.email);
      expect(
        resetUrl.startsWith('https://tokenizer.fr/reset-password?token='),
      ).toBe(true);
      expect(rawToken).toMatch(/^[0-9a-f]{64}$/);
      expect(tokenRepository.create).toHaveBeenCalledWith({
        user,
        tokenHash: sha256(rawToken),
        expiresAt: new Date(Date.now() + TOKEN_TTL_MS),
      });
      expect(tokenRepository.create.mock.calls[0][0].tokenHash).not.toBe(
        rawToken,
      );
      expect(em.flush).toHaveBeenCalled();
    });

    it('should issue a different token on every request', async () => {
      userRepository.findOne.mockResolvedValue(user);

      await service.requestReset(user.email);
      await service.requestReset(user.email);

      const [first, second] = tokenRepository.create.mock.calls.map(
        ([data]) => data.tokenHash,
      );
      expect(first).not.toBe(second);
    });

    it('should keep the token and swallow the error when the mail fails', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      userRepository.findOne.mockResolvedValue(user);
      mailService.sendPasswordReset.mockRejectedValue(new Error('SMTP down'));

      await expect(service.requestReset(user.email)).resolves.toBeUndefined();

      expect(em.flush).toHaveBeenCalled();
      expect(Logger.prototype.error).toHaveBeenCalled();
    });
  });

  describe('validateToken', () => {
    it('should look the token up by its hash, unused only', async () => {
      tokenRepository.findOne.mockResolvedValue({
        user,
        expiresAt: new Date(Date.now() + 60_000),
      });

      await expect(service.validateToken('raw')).resolves.toBeUndefined();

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
      tokenRepository.findOne.mockResolvedValue({
        user,
        expiresAt: new Date(Date.now() - 1),
      });

      await expect(service.validateToken('raw')).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('applyReset', () => {
    it('should update the password and mark the token as used', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-17T10:00:00Z') });
      const token = {
        user,
        expiresAt: new Date(Date.now() + 60_000),
        usedAt: null,
      };
      tokenRepository.findOne.mockResolvedValue(token);

      await service.applyReset('raw', 'N3wPassword!');

      expect(usersService.updatePassword).toHaveBeenCalledWith(
        user,
        'N3wPassword!',
      );
      expect(token.usedAt).toEqual(new Date('2026-12-17T10:00:00Z'));
      expect(em.flush).toHaveBeenCalled();
    });

    it('should not touch the password with an expired token', async () => {
      tokenRepository.findOne.mockResolvedValue({
        user,
        expiresAt: new Date(Date.now() - 1),
        usedAt: null,
      });

      await expect(service.applyReset('raw', 'x')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(usersService.updatePassword).not.toHaveBeenCalled();
    });

    it('should not touch the password with an unknown token', async () => {
      tokenRepository.findOne.mockResolvedValue(null);

      await expect(service.applyReset('raw', 'x')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(usersService.updatePassword).not.toHaveBeenCalled();
    });
  });
});
