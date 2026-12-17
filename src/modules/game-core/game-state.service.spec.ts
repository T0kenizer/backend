import type { GameParticipant } from '@entities/game/game-participant.entity';
import type { GameSession } from '@entities/game/game-session.entity';
import { defaultConfigFor } from '@modules/game-core/game-modes';
import { GameRuntimeService } from '@modules/game-core/game-runtime.service';
import type { GameSessionsService } from '@modules/game-core/game-sessions.service';
import { GameStateService } from '@modules/game-core/game-state.service';
import type { GameSessionState } from '@modules/game-core/runtime/runtime.state';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { fakeTransactionalEm } from '@test/fakes/fake-transactional-em';
import {
  GameMode,
  GameSessionStatus,
  ParticipantRole,
} from '@tokenizer/shared/types';

const GAME_UUID = '11111111-1111-4111-8111-111111111111';
const OWNER_UUID = '22222222-2222-4222-8222-222222222222';

/** A session row as Postgres holds it, counting writes to its game. */
function sessionRow() {
  const rows = [0, 1, 2].map((seatIndex) => ({
    uuid: crypto.randomUUID(),
    seatIndex,
    role: seatIndex === 0 ? ParticipantRole.Host : ParticipantRole.Player,
    displayName: null,
    balance: 1000,
    claimedBy: null,
  })) as unknown as GameParticipant[];

  let state: Nullable<GameSessionState> = null;
  const row = {
    uuid: GAME_UUID,
    status: GameSessionStatus.Lobby,
    closedAt: null as Nullable<Date>,
    config: defaultConfigFor(GameMode.Poker),
    owner: { uuid: OWNER_UUID },
    participants: { getItems: () => rows },
    lastActivityAt: new Date(0),
    writes: 0,
    get runtimeState() {
      return state;
    },
    set runtimeState(next: Nullable<GameSessionState>) {
      row.writes++;
      state = next;
    },
    get isOpen() {
      return (
        row.closedAt === null &&
        (row.status === GameSessionStatus.Lobby ||
          row.status === GameSessionStatus.Running)
      );
    },
  };
  return row;
}

describe('GameStateService', () => {
  let row: ReturnType<typeof sessionRow>;
  let em: ReturnType<typeof fakeTransactionalEm>;
  let sessions: { getGameSessionByUuid: jest.Mock };
  let runtime: GameRuntimeService;
  let service: GameStateService;

  const op = <T>(fn: (session: GameSession) => T) =>
    service.withRoom(GAME_UUID, (session) => Promise.resolve(fn(session)));

  beforeEach(() => {
    row = sessionRow();
    em = fakeTransactionalEm();
    sessions = {
      getGameSessionByUuid: jest
        .fn()
        .mockImplementation(() => Promise.resolve(row)),
    };
    runtime = new GameRuntimeService();
    service = new GameStateService(
      em,
      sessions as unknown as GameSessionsService,
      runtime,
    );
  });

  it('locks the row, then reads it afresh, in one transaction', async () => {
    await op(() => undefined);

    expect(em.transactional).toHaveBeenCalledTimes(1);
    const queries = em.execute.mock.calls.map(([sql]) => sql);
    expect(queries[0]).toMatch(/lock_timeout/);
    expect(queries[1]).toMatch(/for update/);
    expect(sessions.getGameSessionByUuid).toHaveBeenCalledWith(GAME_UUID, {
      refresh: true,
    });
  });

  it('builds a game that has no state yet from its rows, and stores it', async () => {
    const seats = await op(() => runtime.snapshot(GAME_UUID).participants);

    expect(seats).toHaveLength(3);
    expect(row.runtimeState?.id).toBe(GAME_UUID);
    expect(runtime.hasSession(GAME_UUID)).toBe(false);
  });

  it('loads the stored game for the next operation, and stores its changes', async () => {
    await op(() => runtime.startHand(GAME_UUID));

    const dealt = await op(() => runtime.snapshot(GAME_UUID).dealsPlayed);

    expect(dealt).toBe(1);
  });

  it('writes nothing back when the operation only read', async () => {
    await op(() => undefined);
    const writes = row.writes;

    await op(() => runtime.snapshot(GAME_UUID));

    expect(row.writes).toBe(writes);
  });

  it('notes the activity when the operation changes the game', async () => {
    await op(() => runtime.startHand(GAME_UUID));

    expect(row.lastActivityAt.getTime()).toBeGreaterThan(0);
  });

  it('notes no activity when the operation only read', async () => {
    await op(() => undefined);
    row.lastActivityAt = new Date(0);

    await op(() => runtime.snapshot(GAME_UUID));

    expect(row.lastActivityAt.getTime()).toBe(0);
  });

  it('stores a game rebuilt from its rows without noting any activity', async () => {
    await op(() => runtime.snapshot(GAME_UUID));

    expect(row.runtimeState?.id).toBe(GAME_UUID);
    expect(row.lastActivityAt.getTime()).toBe(0);
  });

  it('writes nothing back when the operation throws', async () => {
    await op(() => undefined);
    const writes = row.writes;

    await expect(
      op(() => {
        runtime.startHand(GAME_UUID);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(row.writes).toBe(writes);
    expect(runtime.hasSession(GAME_UUID)).toBe(false);
  });

  it('lets an operation call another on the same table, in the same transaction', async () => {
    await service.withRoom(GAME_UUID, async (outer) => {
      runtime.startHand(GAME_UUID);
      await service.withRoom(GAME_UUID, (inner) => {
        expect(inner).toBe(outer);
        expect(runtime.snapshot(GAME_UUID).dealsPlayed).toBe(1);
        return Promise.resolve();
      });
    });

    expect(em.transactional).toHaveBeenCalledTimes(1);
  });

  it('answers a busy table with a conflict once the lock wait runs out', async () => {
    em.execute.mockImplementation((sql: string) =>
      sql.includes('for update')
        ? Promise.reject(Object.assign(new Error('lock'), { code: '55P03' }))
        : Promise.resolve([]),
    );

    await expect(op(() => undefined)).rejects.toThrow(ConflictException);
  });

  it('refuses a table that does not exist', async () => {
    em.execute.mockResolvedValue([]);

    await expect(op(() => undefined)).rejects.toThrow(NotFoundException);
    await expect(
      service.withRoom('not-a-uuid', () => Promise.resolve()),
    ).rejects.toThrow(NotFoundException);
  });

  it('rebuilds from the rows a state stored in another format', async () => {
    await op(() => runtime.startHand(GAME_UUID));
    row.runtimeState = {
      ...row.runtimeState!,
      format: 0,
    } as unknown as GameSessionState;

    const dealt = await op(() => runtime.snapshot(GAME_UUID).dealsPlayed);

    expect(dealt).toBe(0);
    expect(row.runtimeState?.format).not.toBe(0);
  });

  it('keeps the final state of a game that ended', async () => {
    await op((session) => {
      runtime.closeSession(GAME_UUID);
      (session as { status: GameSessionStatus }).status =
        GameSessionStatus.Finished;
    });
    row.closedAt = new Date();

    const finished = await op(() => runtime.isFinished(GAME_UUID));

    expect(finished).toBe(true);
  });

  it('gives no game to a closed session that never stored one', async () => {
    row.status = GameSessionStatus.Finished;
    row.closedAt = new Date();

    const loaded = await op(() => runtime.hasSession(GAME_UUID));

    expect(loaded).toBe(false);
    expect(row.writes).toBe(0);
  });
});
