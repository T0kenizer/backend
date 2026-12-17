import type { GameSession } from '@entities/game/game-session.entity';
import type { User } from '@entities/user.entity';
import { QueryOrder } from '@mikro-orm/core';
import type { EntityRepository } from '@mikro-orm/postgresql';
import { defaultConfigFor } from '@modules/game-core/game-modes';
import { GameSessionsService } from '@modules/game-core/game-sessions.service';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  GameListScope,
  GameListSortField,
  GameMode,
  GameSessionStatus,
  ParticipantRole,
  SortOrder,
  type ListMyGamesQuery,
} from '@tokenizer/shared/types';

const GAME_UUID = '11111111-1111-4111-8111-111111111111';
const OWNER_UUID = '22222222-2222-4222-8222-222222222222';
/** The caller always names the session — the service invents no fallback. */
const GAME_NAME = "Owner's game";

describe('GameSessionsService', () => {
  let em: {
    persist: jest.Mock;
    flush: jest.Mock;
    transactional: jest.Mock;
    execute: jest.Mock;
    resetTransactionContext: jest.Mock;
  };
  let repository: {
    getEntityManager: () => typeof em;
    findOne: jest.Mock;
    count: jest.Mock;
    findAndCount: jest.Mock;
  };
  let service: GameSessionsService;

  beforeEach(() => {
    em = {
      persist: jest.fn(),
      flush: jest.fn().mockResolvedValue(undefined),
      transactional: jest.fn((cb: (tx: unknown) => Promise<unknown>) => cb(em)),
      execute: jest.fn().mockResolvedValue([]),
      resetTransactionContext: jest.fn(),
    };
    repository = {
      getEntityManager: () => em,
      findOne: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      findAndCount: jest.fn().mockResolvedValue([[], 0]),
    };
    service = new GameSessionsService(
      repository as unknown as EntityRepository<GameSession>,
    );
  });

  it('persists a new session with its declared seats', async () => {
    const owner = {
      uuid: OWNER_UUID,
      username: 'owner',
      displayName: 'Owner',
    } as User;

    const { session, participants } = await service.create(
      owner,
      defaultConfigFor(GameMode.Poker),
      GAME_NAME,
    );

    expect(session.owner).toBe(owner);
    expect(session.name).toBe(GAME_NAME);
    expect(participants).toHaveLength(4);
    // 1 session + 4 seats persisted in a single flush
    expect(em.persist).toHaveBeenCalledTimes(5);
    expect(em.flush).toHaveBeenCalledTimes(1);

    // All seats start unclaimed with no override — the config's default seat
    // name and the owner (host) are resolved elsewhere, not stored here.
    for (const [index, seat] of participants.entries()) {
      expect(seat).toMatchObject({
        seatIndex: index,
        role: index === 0 ? ParticipantRole.Host : ParticipantRole.Player,
        displayName: null,
        claimedBy: null,
        claimedAt: null,
        // A HOST row never links a user: the owner lives on `GameSession.owner`
        user: null,
        balance: 1000,
        initialBalance: 1000,
      });
      expect(seat.session).toBe(session);
    }
  });

  it('stamps a seat when it is claimed', async () => {
    const owner = { uuid: OWNER_UUID, username: 'owner' } as User;
    const { participants } = await service.create(
      owner,
      defaultConfigFor(GameMode.Poker),
      GAME_NAME,
    );

    const claimed = await service.claim(participants[1], 'bob', 'Bob');

    expect(claimed.claimedBy).toBe('bob');
    expect(claimed.displayName).toBe('Bob');
    expect(claimed.claimedAt).toBeInstanceOf(Date);
    expect(em.flush).toHaveBeenCalledTimes(2);
  });

  it('claiming without a displayName leaves the override unset', async () => {
    const owner = { uuid: OWNER_UUID, username: 'owner' } as User;
    const { participants } = await service.create(
      owner,
      defaultConfigFor(GameMode.Poker),
      GAME_NAME,
    );

    const claimed = await service.claim(participants[1], 'bob');

    expect(claimed.claimedBy).toBe('bob');
    expect(claimed.displayName).toBeNull();
  });

  describe('getGameSessionByUuid', () => {
    it('rejects malformed uuids before they reach the database', async () => {
      await expect(service.getGameSessionByUuid('nope')).rejects.toThrow(
        NotFoundException,
      );
      expect(repository.findOne).not.toHaveBeenCalled();
    });

    it('throws when the session does not exist', async () => {
      await expect(service.getGameSessionByUuid(GAME_UUID)).rejects.toThrow(
        NotFoundException,
      );
      // `owner` rides along so a snapshot can answer `canAddSeat`, which
      // depends on the owner's plan.
      expect(repository.findOne).toHaveBeenCalledWith(
        { uuid: GAME_UUID },
        {
          populate: ['participants.avatar', 'owner', 'runtimeState'],
          refresh: false,
        },
      );
    });
  });

  it('stamps the session as closed', async () => {
    const session = { closedAt: null } as unknown as GameSession;

    await service.close(session);

    expect(session.closedAt).toBeInstanceOf(Date);
    expect(em.flush).toHaveBeenCalled();
  });

  describe('active games quota', () => {
    const owner = { uuid: OWNER_UUID } as User;
    const create = (maxActive?: number) =>
      service.create(
        owner,
        defaultConfigFor(GameMode.Poker),
        GAME_NAME,
        maxActive,
      );

    it('counts only the owned games waiting or in progress', async () => {
      await service.countActive(OWNER_UUID);

      expect(repository.count).toHaveBeenCalledWith({
        owner: OWNER_UUID,
        status: {
          $in: [GameSessionStatus.Lobby, GameSessionStatus.Running],
        },
      });
    });

    it('creates under the limit, counting under a per-owner lock', async () => {
      repository.count.mockResolvedValue(2);

      await create(3);

      expect(em.execute).toHaveBeenCalledWith(
        expect.stringMatching(/pg_advisory_xact_lock/),
        [`game-quota:${OWNER_UUID}`],
      );
      expect(em.flush).toHaveBeenCalled();
    });

    it('refuses once the limit is reached, pointing at abandoning one', async () => {
      repository.count.mockResolvedValue(3);

      await expect(create(3)).rejects.toThrow(ForbiddenException);
      await expect(create(3)).rejects.toThrow(/abandon/);
      expect(em.persist).not.toHaveBeenCalled();
    });

    it('takes no lock and counts nothing for an unlimited plan', async () => {
      await create();

      expect(em.transactional).not.toHaveBeenCalled();
      expect(repository.count).not.toHaveBeenCalled();
    });
  });

  describe('listForUser', () => {
    const list = (
      scope: GameListScope,
      sort: Partial<Pick<ListMyGamesQuery, 'sort' | 'order'>> = {},
    ) =>
      service.listForUser(OWNER_UUID, {
        scope,
        offset: 0,
        limit: 20,
        order: SortOrder.Asc,
        ...sort,
      });
    const orderByOf = () =>
      (
        repository.findAndCount.mock.calls[0] as [unknown, { orderBy: unknown }]
      )[1].orderBy;
    const filterOf = () =>
      (repository.findAndCount.mock.calls[0] as [Record<string, unknown>])[0];

    it('lists the games the user owns or holds a seat in', async () => {
      await list(GameListScope.All);

      expect(filterOf().$or).toEqual([
        { owner: OWNER_UUID },
        { participants: { claimedBy: OWNER_UUID } },
      ]);
    });

    it.each([
      [
        GameListScope.Active,
        [GameSessionStatus.Lobby, GameSessionStatus.Running],
      ],
      [
        GameListScope.Ended,
        [GameSessionStatus.Finished, GameSessionStatus.Abandoned],
      ],
    ])('filters the %s scope by status', async (scope, statuses) => {
      await list(scope);

      expect(filterOf().status).toEqual({ $in: statuses });
    });

    it('puts the most recently played first, one page at a time', async () => {
      repository.findAndCount.mockResolvedValue([[{ uuid: GAME_UUID }], 41]);

      const { items, total } = await list(GameListScope.Active);

      expect(items).toHaveLength(1);
      expect(total).toBe(41);
      expect(repository.findAndCount).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orderBy: [
            { lastActivityAt: QueryOrder.DESC_NULLS_LAST },
            { uuid: QueryOrder.ASC },
          ],
          offset: 0,
          limit: 20,
        }),
      );
    });

    it('sorts on the field the query names, in its direction', async () => {
      await list(GameListScope.Ended, {
        sort: GameListSortField.ClosedAt,
        order: SortOrder.Desc,
      });

      expect(orderByOf()).toEqual([
        { closedAt: QueryOrder.DESC_NULLS_LAST },
        { uuid: QueryOrder.ASC },
      ]);
    });

    it('sorts by name', async () => {
      await list(GameListScope.All, { sort: GameListSortField.Name });

      expect(orderByOf()).toEqual([
        { name: QueryOrder.ASC_NULLS_LAST },
        { uuid: QueryOrder.ASC },
      ]);
    });
  });
});
