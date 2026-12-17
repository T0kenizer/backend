import type { GameParticipant } from '@entities/game/game-participant.entity';
import type { GameSession } from '@entities/game/game-session.entity';
import { EntityManager } from '@mikro-orm/postgresql';
import * as Constants from '@modules/game-core/game-core.constants';
import type { SeatInit } from '@modules/game-core/game-core.types';
import { GameRuntimeService } from '@modules/game-core/game-runtime.service';
import { GameSessionsService } from '@modules/game-core/game-sessions.service';
import type { GameSessionState } from '@modules/game-core/runtime/runtime.state';
import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DELETED_USER_CLAIM } from '@tokenizer/shared/constants/users.constants';
import { gameConfigSchema } from '@tokenizer/shared/schemas';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const LOCK_NOT_AVAILABLE = '55P03';

@Injectable()
export class GameStateService {
  private readonly logger = new Logger(GameStateService.name);
  /** The tables this async call chain already holds, and their sessions. */
  private readonly held = new AsyncLocalStorage<
    ReadonlyMap<string, GameSession>
  >();

  constructor(
    private readonly em: EntityManager,
    private readonly gameSessionsService: GameSessionsService,
    private readonly runtime: GameRuntimeService,
  ) {}

  async withRoom<T>(
    gameUuid: string,
    fn: (session: GameSession) => Promise<T>,
  ): Promise<T> {
    const held = this.held.getStore();
    const current = held?.get(gameUuid);
    if (current) return fn(current);

    if (!z.uuid().safeParse(gameUuid).success) {
      throw new NotFoundException('Game session not found');
    }

    let fork: Optional<EntityManager>;
    try {
      return await this.em.transactional(
        async (em) => {
          fork = em;
          await em.execute(
            `set local lock_timeout = ${Constants.GAME_LOCK_TIMEOUT_MS}`,
          );
          // The bare row: Postgres refuses FOR UPDATE on the nullable side of
          // the joins a populate would add.
          const locked = await em.execute<unknown[]>(
            'select 1 from game_sessions where uuid = ? for update',
            [gameUuid],
          );
          if (locked.length === 0) {
            throw new NotFoundException('Game session not found');
          }

          const session = await this.gameSessionsService.getGameSessionByUuid(
            gameUuid,
            { refresh: true },
          );
          const loaded = this.load(session);
          try {
            const result = await this.held.run(
              new Map([...(held ?? []), [gameUuid, session]]),
              () => fn(session),
            );
            this.store(session, loaded);
            return result;
          } finally {
            this.runtime.disposeSession(gameUuid);
          }
        },
        // A fresh identity map: nothing read before the lock is trusted.
        { clear: true },
      );
    } catch (err) {
      if ((err as { code?: string }).code === LOCK_NOT_AVAILABLE) {
        throw new ConflictException('The table is busy; try again');
      }
      throw err;
    } finally {
      // The entities read here outlive the transaction (the session goes on to
      // decorate a snapshot), and stay bound to this fork: unbound from its
      // finished transaction, their lazy loads go through the pool instead of
      // failing with "Transaction query already complete".
      fork?.resetTransactionContext();
    }
  }

  private load(session: GameSession): Loaded {
    const gameUuid = session.uuid;
    this.runtime.disposeSession(gameUuid);

    const stored = session.runtimeState ?? null;
    if (stored !== null && this.runtime.importState(stored)) {
      const state = normalize(stored);
      return { stored: state, baseline: state };
    }
    if (stored !== null) {
      this.logger.warn(
        `Stored state of ${gameUuid} is in another format; rebuilding it from its rows`,
      );
    }
    if (session.isOpen) {
      this.runtime.registerSession(
        gameUuid,
        gameConfigSchema.parse(session.config),
        session.owner?.uuid ?? DELETED_USER_CLAIM,
        seatInits(session.participants.getItems()),
      );
    }
    return { stored: null, baseline: this.exported(gameUuid) };
  }

  private store(session: GameSession, { stored, baseline }: Loaded): void {
    const state = this.exported(session.uuid);
    if (state === null) return;

    if (!isDeepStrictEqual(state, stored)) session.runtimeState = state;
    if (!isDeepStrictEqual(state, baseline))
      session.lastActivityAt = new Date();
  }

  private exported(gameUuid: string): Nullable<GameSessionState> {
    if (!this.runtime.hasSession(gameUuid)) return null;
    return normalize(this.runtime.exportState(gameUuid));
  }
}

interface Loaded {
  stored: Nullable<GameSessionState>;
  baseline: Nullable<GameSessionState>;
}

function normalize(state: GameSessionState): GameSessionState {
  return JSON.parse(JSON.stringify(state)) as GameSessionState;
}

export function seatInits(rows: GameParticipant[]): SeatInit[] {
  return rows.map((p) => ({
    id: p.uuid,
    seatIndex: p.seatIndex,
    role: p.role,
    displayNameOverride: p.displayName,
    balance: p.balance,
    controller: p.claimedBy,
  }));
}
