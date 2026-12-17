import * as Constants from '@modules/game-core/game-core.constants';
import {
  HOT_GAMES_KEY,
  codeKey,
  uuidKey,
} from '@modules/game-core/game-redis.keys';
import { RedisQueueService } from '@modules/redis/services/redis-queue.service';
import { Injectable, Logger } from '@nestjs/common';
import { JOIN_CODE_LENGTH } from '@tokenizer/shared/constants/games.constants';
import * as crypto from 'crypto';

export interface HotGame {
  gameUuid: string;
  lastUsedAt: number;
}

@Injectable()
export class GameCodesService {
  private readonly logger = new Logger(GameCodesService.name);

  constructor(private readonly redisService: RedisQueueService) {}

  public async issue(gameUuid: string): Promise<string> {
    const client = this.redisService.client;

    for (
      let attempt = 0;
      attempt < Constants.JOIN_CODE_MAX_ATTEMPTS;
      attempt++
    ) {
      const code = this.drawCode();
      const claimed = await client.set(codeKey(code), gameUuid, {
        condition: 'NX',
        expiration: { type: 'EX', value: Constants.JOIN_CODE_TTL_SECONDS },
      });
      if (claimed === null) continue;

      await client
        .multi()
        .set(uuidKey(gameUuid), code, {
          expiration: { type: 'EX', value: Constants.JOIN_CODE_TTL_SECONDS },
        })
        .zAdd(HOT_GAMES_KEY, { score: Date.now(), value: gameUuid })
        .exec();
      return code;
    }

    this.logger.error(
      `Could not mint a join code for ${gameUuid} in ${Constants.JOIN_CODE_MAX_ATTEMPTS} attempts`,
    );
    throw new Error('Failed to generate a unique join code');
  }

  public async heatUp(gameUuid: string): Promise<boolean> {
    if (await this.touch(gameUuid)) return false;
    await this.issue(gameUuid);
    return true;
  }

  public async resolve(code: string): Promise<Nullable<string>> {
    return this.redisService.client.get(codeKey(code));
  }

  protected drawCode(): string {
    const max = 10 ** JOIN_CODE_LENGTH;
    return crypto.randomInt(0, max).toString().padStart(JOIN_CODE_LENGTH, '0');
  }

  public async codeFor(gameUuid: string): Promise<Nullable<string>> {
    return this.redisService.client.get(uuidKey(gameUuid));
  }

  public async isHot(gameUuid: string): Promise<boolean> {
    return (await this.redisService.client.exists(uuidKey(gameUuid))) === 1;
  }

  public async touch(gameUuid: string): Promise<boolean> {
    const code = await this.codeFor(gameUuid);
    if (!code) return false;

    await this.redisService.client
      .multi()
      .expire(codeKey(code), Constants.JOIN_CODE_TTL_SECONDS)
      .expire(uuidKey(gameUuid), Constants.JOIN_CODE_TTL_SECONDS)
      .zAdd(HOT_GAMES_KEY, { score: Date.now(), value: gameUuid })
      .exec();
    return true;
  }

  public async revoke(gameUuid: string): Promise<void> {
    const code = await this.codeFor(gameUuid);
    const tx = this.redisService.client.multi();
    if (code) tx.del(codeKey(code)).del(uuidKey(gameUuid));
    await tx.zRem(HOT_GAMES_KEY, gameUuid).exec();
  }

  public async hotGames(): Promise<HotGame[]> {
    const entries = await this.redisService.client.zRangeWithScores(
      HOT_GAMES_KEY,
      0,
      -1,
    );
    return entries.map(({ value, score }) => ({
      gameUuid: value,
      lastUsedAt: score,
    }));
  }
}
