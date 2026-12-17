import type { File } from '@entities/file.entity';
import type { GameParticipant } from '@entities/game/game-participant.entity';
import type { GameSession } from '@entities/game/game-session.entity';
import type { MikroORM } from '@mikro-orm/core';
import type { ConfigService } from '@modules/config/config.service';
import type { FilesService } from '@modules/files/files.service';
import type { GameCodesService } from '@modules/game-core/game-codes.service';
import type { GameLifecycleService } from '@modules/game-core/game-lifecycle.service';
import { defaultConfigFor } from '@modules/game-core/game-modes';
import type { GamePresenceService } from '@modules/game-core/game-presence.service';
import { GameRoomsService } from '@modules/game-core/game-rooms.service';
import { GameRuntimeService } from '@modules/game-core/game-runtime.service';
import type { GameSessionsService } from '@modules/game-core/game-sessions.service';
import { GameStateService } from '@modules/game-core/game-state.service';
import { GameTokensService } from '@modules/game-core/game-tokens.service';
import type { UsersService } from '@modules/users/users.service';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { fakeTransactionalEm } from '@test/fakes/fake-transactional-em';
import {
  GameListScope,
  GameMode,
  GameServerEvent,
  GameSessionStatus,
  ParticipantRole,
  Plan,
  PokerAction,
  SortOrder,
  type GameConfig,
  type GameSnapshot,
  type ListMyGamesQuery,
} from '@tokenizer/shared/types';

// @CreateRequestContext() insists on a real `MikroORM` instance; neuter it so
// the service can run against fakes. The DB work itself is faked below anyway.
jest.mock('@mikro-orm/core', () => ({
  ...jest.requireActual<typeof import('@mikro-orm/core')>('@mikro-orm/core'),
  CreateRequestContext: () => () => undefined,
}));

// Faked in the constructor; mocked here so the import chain does not drag the
// whole files module (and sharp's native bindings) into the test runtime.
jest.mock('@modules/users/users.service', () => ({
  UsersService: class {},
}));
jest.mock('@modules/files/files.service', () => ({
  FilesService: class {},
}));

const GAME_UUID = '11111111-1111-4111-8111-111111111111';
const OWNER_UUID = '22222222-2222-4222-8222-222222222222';
const JOIN_CODE = '481920';
/** The API requires a name, so every creation in here carries one. */
const GAME_NAME = "Owner's game";

/** Persisted seat rows as `GameSessionsService` creates them: all unclaimed. */
function seatRows(): GameParticipant[] {
  return Array.from({ length: 4 }, (_, seatIndex) => ({
    uuid: crypto.randomUUID(),
    seatIndex,
    role: seatIndex === 0 ? ParticipantRole.Host : ParticipantRole.Player,
    displayName: null,
    initialBalance: 1000,
    balance: 1000,
    claimedBy: null,
    claimedAt: null,
  })) as unknown as GameParticipant[];
}

function persistedSession(
  rows: GameParticipant[],
  overrides: Partial<GameSession> = {},
): GameSession {
  const session = {
    uuid: GAME_UUID,
    name: GAME_NAME,
    status: GameSessionStatus.Lobby,
    closedAt: null as Nullable<Date>,
    lastActivityAt: new Date(),
    runtimeState: null,
    config: defaultConfigFor(GameMode.Poker),
    owner: { uuid: OWNER_UUID, plan: Plan.Free },
    createdAt: new Date('2026-12-01T10:00:00Z'),
    participants: { getItems: () => rows },
    ...overrides,
  };
  Object.defineProperty(session, 'isOpen', {
    get(this: typeof session) {
      return (
        this.closedAt === null &&
        (this.status === GameSessionStatus.Lobby ||
          this.status === GameSessionStatus.Running)
      );
    },
  });
  return session as unknown as GameSession;
}

function handOf(snapshot: GameSnapshot) {
  if (snapshot.mode !== GameMode.Poker || !snapshot.currentHand) {
    throw new Error('Expected a poker hand in progress');
  }
  return snapshot.currentHand;
}

describe('GameRoomsService', () => {
  let rows: GameParticipant[];
  let session: GameSession;
  let gameSessions: {
    create: jest.Mock;
    getGameSessionByUuid: jest.Mock;
    claim: jest.Mock;
    updateSeat: jest.Mock;
    syncBalances: jest.Mock;
    setStatus: jest.Mock;
    close: jest.Mock;
    addParticipant: jest.Mock;
    setAvatar: jest.Mock;
    listForUser: jest.Mock;
    countActive: jest.Mock;
  };
  let users: {
    getUserByUuid: jest.Mock;
    findUserByUuid: jest.Mock;
    findUsersByUuids: jest.Mock;
    buildAvatarUrl: jest.Mock;
  };
  let files: { create: jest.Mock; buildCachedSignedUrl: jest.Mock };
  let codes: {
    issue: jest.Mock;
    heatUp: jest.Mock;
    resolve: jest.Mock;
    codeFor: jest.Mock;
    isHot: jest.Mock;
    touch: jest.Mock;
    revoke: jest.Mock;
    hotGames: jest.Mock;
  };
  /** The table's temperature as Redis holds it: its code and last use. */
  let hot: Nullable<{ lastUsedAt: number }>;
  let presence: {
    isRoomEmpty: jest.Mock;
    connectedParticipants: jest.Mock;
    broadcast: jest.Mock;
    closeRoom: jest.Mock;
  };
  let lifecycle: {
    scheduleRoomRelease: jest.Mock;
    cancelRoomRelease: jest.Mock;
    scheduleRoomTeardown: jest.Mock;
    cancelRoomTeardown: jest.Mock;
    schedulePlayerDeparture: jest.Mock;
    cancelPlayerDeparture: jest.Mock;
  };
  let tokens: GameTokensService;
  let runtime: GameRuntimeService;
  let service: GameRoomsService;

  /** Whether the table is hot: its join code is stored. */
  const isHot = () => hot !== null;

  beforeEach(() => {
    rows = seatRows();
    session = persistedSession(rows);

    gameSessions = {
      create: jest.fn().mockResolvedValue({ session, participants: rows }),
      getGameSessionByUuid: jest.fn().mockResolvedValue(session),
      claim: jest
        .fn()
        .mockImplementation((row: GameParticipant, holder: string) => {
          row.claimedBy = holder;
          row.claimedAt = new Date();
          return Promise.resolve(row);
        }),
      updateSeat: jest.fn().mockResolvedValue(undefined),
      syncBalances: jest.fn().mockResolvedValue(undefined),
      setStatus: jest.fn().mockResolvedValue(session),
      close: jest
        .fn()
        .mockImplementation((s: GameSession, status: GameSessionStatus) => {
          s.status = status;
          (s as { closedAt: Nullable<Date> }).closedAt = new Date();
          return Promise.resolve(s);
        }),
      addParticipant: jest
        .fn()
        .mockImplementation(
          (
            _session: GameSession,
            seatIndex: number,
            displayName: string,
            initialBalance: number,
          ) => {
            const row = {
              uuid: crypto.randomUUID(),
              seatIndex,
              role: ParticipantRole.Player,
              displayName,
              initialBalance,
              balance: initialBalance,
              claimedBy: null,
              claimedAt: null,
            } as unknown as GameParticipant;
            rows.push(row);
            return Promise.resolve(row);
          },
        ),
      listForUser: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve({ items: [session], total: 1 }),
        ),
      countActive: jest.fn().mockResolvedValue(1),
      setAvatar: jest
        .fn()
        .mockImplementation((row: GameParticipant, avatar: Nullable<File>) => {
          row.avatar = avatar
            ? ({
                load: () => Promise.resolve(avatar),
              } as unknown as GameParticipant['avatar'])
            : undefined;
          return Promise.resolve(row);
        }),
    };
    users = {
      getUserByUuid: jest.fn().mockResolvedValue({
        uuid: OWNER_UUID,
        username: 'owner',
        displayName: 'Owner',
        avatar: null,
        plan: Plan.Free,
      }),
      findUserByUuid: jest.fn().mockResolvedValue(null),
      findUsersByUuids: jest.fn().mockResolvedValue([]),
      buildAvatarUrl: jest.fn().mockResolvedValue(null),
    };
    files = {
      create: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve({ uuid: crypto.randomUUID() } as File),
        ),
      buildCachedSignedUrl: jest
        .fn()
        .mockImplementation((file: File) =>
          Promise.resolve(`https://storage.test/${file.uuid}`),
        ),
    };
    hot = null;
    codes = {
      issue: jest.fn().mockImplementation(() => {
        hot = { lastUsedAt: Date.now() };
        return Promise.resolve(JOIN_CODE);
      }),
      heatUp: jest.fn().mockImplementation(async () => {
        if (await codes.touch(GAME_UUID)) return false;
        await codes.issue(GAME_UUID);
        return true;
      }),
      resolve: jest.fn().mockResolvedValue(null),
      codeFor: jest
        .fn()
        .mockImplementation(() => Promise.resolve(hot ? JOIN_CODE : null)),
      isHot: jest.fn().mockImplementation(() => Promise.resolve(hot !== null)),
      touch: jest.fn().mockImplementation(() => {
        if (hot) hot.lastUsedAt = Date.now();
        return Promise.resolve(hot !== null);
      }),
      revoke: jest.fn().mockImplementation(() => {
        hot = null;
        return Promise.resolve();
      }),
      hotGames: jest
        .fn()
        .mockImplementation(() =>
          Promise.resolve(hot ? [{ gameUuid: GAME_UUID, ...hot }] : []),
        ),
    };
    presence = {
      isRoomEmpty: jest.fn().mockResolvedValue(true),
      connectedParticipants: jest.fn().mockResolvedValue(new Set<string>()),
      broadcast: jest.fn(),
      closeRoom: jest.fn(),
    };
    lifecycle = {
      scheduleRoomRelease: jest.fn().mockResolvedValue(undefined),
      cancelRoomRelease: jest.fn().mockResolvedValue(undefined),
      scheduleRoomTeardown: jest.fn().mockResolvedValue(undefined),
      cancelRoomTeardown: jest.fn().mockResolvedValue(undefined),
      schedulePlayerDeparture: jest.fn().mockResolvedValue(undefined),
      cancelPlayerDeparture: jest.fn().mockResolvedValue(undefined),
    };
    tokens = new GameTokensService(new JwtService(), {
      get: jest.fn().mockReturnValue('test-secret'),
    } as unknown as ConfigService);
    runtime = new GameRuntimeService();

    service = new GameRoomsService(
      {} as MikroORM,
      gameSessions as unknown as GameSessionsService,
      users as unknown as UsersService,
      runtime,
      new GameStateService(
        fakeTransactionalEm(),
        gameSessions as unknown as GameSessionsService,
        runtime,
      ),
      codes as unknown as GameCodesService,
      presence as unknown as GamePresenceService,
      lifecycle as unknown as GameLifecycleService,
      tokens,
      files as unknown as FilesService,
    );
  });

  describe('createGame', () => {
    it('mints a code, seats the owner in the HOST seat and issues their token', async () => {
      const result = await service.createGame(OWNER_UUID, {
        name: GAME_NAME,
        mode: GameMode.Poker,
      });

      expect(codes.issue).toHaveBeenCalledWith(GAME_UUID);
      expect(result.snapshot.joinCode).toBe(JOIN_CODE);

      const host = result.snapshot.participants.find(
        (p) => p.role === ParticipantRole.Host,
      );
      expect(host?.id).toBe(result.participantId);
      expect(host?.claimed).toBe(true);
      expect(tokens.verify(result.token, GAME_UUID)).toMatchObject({
        participantId: result.participantId,
      });
    });

    it('refuses to create a game for anything but a real user uuid', async () => {
      await expect(
        service.createGame('not-a-uuid', {
          name: GAME_NAME,
          mode: GameMode.Poker,
        }),
      ).rejects.toThrow(BadRequestException);
    });

    describe('plan limits', () => {
      const configWithSeats = (count: number): GameConfig => {
        const config = defaultConfigFor(GameMode.Poker);
        return {
          ...config,
          seating: {
            ...config.seating,
            seats: Array.from({ length: count }, (_, index) => ({
              displayName: `Seat ${index + 1}`,
            })),
          },
        };
      };

      // How configurable a table is belongs to the mode, not to the plan: a
      // host who may open the game may set it up. What the plan still caps is
      // how many chairs are round it, which is the assertion below.
      it('lets a free user set up the mode they are allowed to open', async () => {
        await expect(
          service.createGame(OWNER_UUID, {
            name: GAME_NAME,
            mode: GameMode.Poker,
            config: defaultConfigFor(GameMode.Poker),
          }),
        ).resolves.toBeDefined();
      });

      it('lets a free user open the mode on its own defaults', async () => {
        await expect(
          service.createGame(OWNER_UUID, {
            name: GAME_NAME,
            mode: GameMode.Poker,
          }),
        ).resolves.toBeDefined();
      });

      it('lets a premium user submit a custom config within their seat cap', async () => {
        users.getUserByUuid.mockResolvedValueOnce({
          uuid: OWNER_UUID,
          username: 'owner',
          displayName: 'Owner',
          avatar: null,
          plan: Plan.Premium,
        });

        await expect(
          service.createGame(OWNER_UUID, {
            name: GAME_NAME,
            mode: GameMode.Poker,
            config: configWithSeats(12),
          }),
        ).resolves.toBeDefined();
      });

      it('rejects a premium user exceeding their own, higher seat cap', async () => {
        users.getUserByUuid.mockResolvedValueOnce({
          uuid: OWNER_UUID,
          username: 'owner',
          displayName: 'Owner',
          avatar: null,
          plan: Plan.Premium,
        });

        await expect(
          service.createGame(OWNER_UUID, {
            name: GAME_NAME,
            mode: GameMode.Poker,
            config: configWithSeats(13),
          }),
        ).rejects.toThrow(ForbiddenException);
      });
    });

    describe('modes', () => {
      it('lets a free user open a table in a mode their plan includes', async () => {
        await expect(
          service.createGame(OWNER_UUID, {
            name: GAME_NAME,
            mode: GameMode.Poker,
          }),
        ).resolves.toBeDefined();
      });

      it('rejects a mode the plan does not include', async () => {
        users.getUserByUuid.mockResolvedValueOnce({
          uuid: OWNER_UUID,
          username: 'owner',
          displayName: 'Owner',
          avatar: null,
          plan: Plan.Anonymous,
        });

        await expect(
          service.createGame(OWNER_UUID, {
            name: GAME_NAME,
            mode: GameMode.Poker,
          }),
        ).rejects.toThrow(ForbiddenException);
      });

      it('refuses the sandbox to a plan that does not pay for it', async () => {
        await expect(
          service.createGame(OWNER_UUID, {
            name: GAME_NAME,
            mode: GameMode.Free,
          }),
        ).rejects.toThrow(ForbiddenException);
      });

      it('opens the sandbox for a plan that does', async () => {
        users.getUserByUuid.mockResolvedValueOnce({
          uuid: OWNER_UUID,
          username: 'owner',
          displayName: 'Owner',
          avatar: null,
          plan: Plan.Premium,
        });

        await expect(
          service.createGame(OWNER_UUID, {
            name: GAME_NAME,
            mode: GameMode.Free,
          }),
        ).resolves.toBeDefined();
      });

      it('answers what a host may open a table in, poker first', () => {
        expect(Object.keys(service.listModes())).toEqual([
          GameMode.Poker,
          GameMode.Free,
        ]);
      });

      it('says out loud which of the modes is still an experiment', () => {
        const experimental = Object.values(service.listModes())
          .filter((entry) => entry.experimental)
          .map((entry) => entry.mode);

        expect(experimental).toEqual([GameMode.Free]);
      });
    });

    describe('seats override', () => {
      const seatsOf = (count: number) =>
        Array.from({ length: count }, (_, index) => ({
          displayName: `Seat ${index + 1}`,
        }));

      it("lets a free user override the mode's seat count, within their cap", async () => {
        await expect(
          service.createGame(OWNER_UUID, {
            name: GAME_NAME,
            mode: GameMode.Poker,
            seats: seatsOf(2),
          }),
        ).resolves.toBeDefined();
      });

      it('rejects a free user overriding the seats beyond their cap', async () => {
        await expect(
          service.createGame(OWNER_UUID, {
            name: GAME_NAME,
            mode: GameMode.Poker,
            seats: seatsOf(5),
          }),
        ).rejects.toThrow(ForbiddenException);
      });
    });
  });

  describe('joinGame', () => {
    beforeEach(async () => {
      await service.createGame(OWNER_UUID, {
        name: GAME_NAME,
        mode: GameMode.Poker,
      });
    });

    it('seats a guest, issues a token, and never puts them in the host seat', async () => {
      const result = await service.joinGame(GAME_UUID, { displayName: 'Bob' });

      const bob = result.snapshot.participants.find(
        (p) => p.id === result.participantId,
      );
      expect(bob?.role).toBe(ParticipantRole.Player);
      expect(bob?.seatIndex).toBe(1);
      expect(bob?.displayName).toBe('Bob');
      expect(tokens.verify(result.token, GAME_UUID).participantId).toBe(
        result.participantId,
      );
    });

    it('gives a returning player their seat back when they present their token', async () => {
      const first = await service.joinGame(GAME_UUID, { displayName: 'Bob' });

      // A page refresh: same token, same seat, no second chair taken.
      const again = await service.joinGame(GAME_UUID, { token: first.token });

      expect(again.participantId).toBe(first.participantId);
      expect(again.snapshot.participants.filter((p) => p.claimed)).toHaveLength(
        2,
      ); // the host and Bob, not three
    });

    it('gives a signed-in player their seat back without a token', async () => {
      const userUuid = '55555555-5555-4555-8555-555555555555';
      const first = await service.joinGame(GAME_UUID, {}, userUuid);

      const again = await service.joinGame(GAME_UUID, {}, userUuid);

      expect(again.participantId).toBe(first.participantId);
    });

    it('refuses a token minted for a different game', async () => {
      const foreign = tokens.issue({
        gameUuid: '99999999-9999-4999-8999-999999999999',
        participantId: rows[1].uuid,
      });

      await expect(
        service.joinGame(GAME_UUID, { token: foreign }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('refuses to join a closed session', async () => {
      session.status = GameSessionStatus.Abandoned;
      (session as { closedAt: Nullable<Date> }).closedAt = new Date();

      await expect(service.joinGame(GAME_UUID, {})).rejects.toThrow(
        BadRequestException,
      );
    });

    describe('pulling up a chair at a full table', () => {
      /** Fills every declared seat, which is what `canAddSeat` asks for. */
      const fillTheTable = async () => {
        for (let seat = 1; seat < rows.length; seat++) {
          await service.joinGame(GAME_UUID, { seatIndex: seat });
        }
      };

      /** Four declared seats against a four-seat cap can never grow. */
      const withRoomToGrow = () => {
        (session.owner as { plan: Plan }).plan = Plan.Premium;
      };

      it('opens a seat and sits the newcomer in it, in one call', async () => {
        withRoomToGrow();
        await fillTheTable();

        const result = await service.joinGame(GAME_UUID, {
          displayName: 'Late',
          openExtraSeat: true,
        });

        const seats = result.snapshot.participants;
        expect(seats).toHaveLength(5);
        // The chair it opened is the chair it sat in: a table never grows a
        // seat that nobody is holding.
        const late = seats.find((p) => p.id === result.participantId);
        expect(late?.seatIndex).toBe(4);
        expect(late?.claimed).toBe(true);
        expect(late?.displayName).toBe('Late');
        expect(seats.every((p) => p.claimed)).toBe(true);
      });

      it('refuses while a free chair is still going', async () => {
        withRoomToGrow();

        await expect(
          service.joinGame(GAME_UUID, { openExtraSeat: true }),
        ).rejects.toThrow(/free seat/i);
        expect(gameSessions.addParticipant).not.toHaveBeenCalled();
      });

      it("refuses past the owner's plan cap", async () => {
        // Four declared seats on a plan that stops at four: full is as big as
        // this table gets, whoever turns up.
        await fillTheTable();

        await expect(
          service.joinGame(GAME_UUID, { openExtraSeat: true }),
        ).rejects.toThrow(ForbiddenException);
        expect(gameSessions.addParticipant).not.toHaveBeenCalled();
      });

      it('refuses at a table whose size the host fixed', async () => {
        withRoomToGrow();
        const config = defaultConfigFor(GameMode.Poker);
        session.config = {
          ...config,
          seating: { ...config.seating, allowExtraSeats: false },
        };
        // The game was stored before the host fixed the size: rebuild it.
        (session as { runtimeState: unknown }).runtimeState = null;
        await service.ensureRoomOpen(GAME_UUID);
        await fillTheTable();

        await expect(
          service.joinGame(GAME_UUID, { openExtraSeat: true }),
        ).rejects.toThrow(/fixed number of seats/i);
      });
    });
  });

  describe('host-only transitions', () => {
    let hostToken: string;
    let hostSeat: string;
    let playerSeat: string;

    beforeEach(async () => {
      const host = await service.createGame(OWNER_UUID, {
        name: GAME_NAME,
        mode: GameMode.Poker,
      });
      hostToken = host.token;
      hostSeat = host.participantId;
      playerSeat = (await service.joinGame(GAME_UUID, { displayName: 'Bob' }))
        .participantId;
    });

    it('lets the HOST seat deal a hand', async () => {
      const { snapshot } = await service.startHand(GAME_UUID, hostSeat);

      expect(
        snapshot.mode === GameMode.Poker ? snapshot.currentHand : null,
      ).not.toBeNull();
      expect(gameSessions.setStatus).toHaveBeenCalledWith(
        session,
        GameSessionStatus.Running,
      );
    });

    it('refuses a player seat dealing a hand', async () => {
      await expect(service.startHand(GAME_UUID, playerSeat)).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('refuses a player seat closing the game', async () => {
      await expect(service.closeGame(GAME_UUID, playerSeat)).rejects.toThrow(
        ForbiddenException,
      );
      expect(gameSessions.close).not.toHaveBeenCalled();
    });

    it('settles balances and retires the code on close', async () => {
      await service.closeGame(GAME_UUID, hostSeat);

      expect(gameSessions.syncBalances).toHaveBeenCalled();
      expect(gameSessions.close).toHaveBeenCalledWith(
        session,
        GameSessionStatus.Finished,
      );
      expect(codes.revoke).toHaveBeenCalledWith(GAME_UUID);
      // hostToken is now worth nothing: the session refuses to re-open.
      expect(tokens.verify(hostToken, GAME_UUID)).toBeDefined();
      await expect(service.ensureRoomOpen(GAME_UUID)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('keeps the room up so the table can be told it is over', async () => {
      await service.closeGame(GAME_UUID, hostSeat);

      // The caller broadcasts the final snapshot into this very room; dropping
      // the sockets here would empty it before the message went out.
      expect(presence.closeRoom).not.toHaveBeenCalled();
      expect(lifecycle.scheduleRoomTeardown).toHaveBeenCalledWith(GAME_UUID);
    });

    it('reclaims the room when the last viewer closes the recap', async () => {
      await service.closeGame(GAME_UUID, hostSeat);
      presence.isRoomEmpty.mockResolvedValue(true);
      lifecycle.scheduleRoomRelease.mockClear();

      await service.onPlayerDisconnected(GAME_UUID, hostSeat);

      expect(presence.closeRoom).toHaveBeenCalledWith(GAME_UUID);
      expect(isHot()).toBe(false);
      // Nothing to abandon and nobody to tell: the table is already over.
      expect(lifecycle.scheduleRoomRelease).not.toHaveBeenCalled();
      expect(lifecycle.schedulePlayerDeparture).not.toHaveBeenCalled();
    });

    it('holds the recap open while somebody is still reading it', async () => {
      await service.closeGame(GAME_UUID, hostSeat);
      presence.isRoomEmpty.mockResolvedValue(false);

      await service.onPlayerDisconnected(GAME_UUID, hostSeat);

      expect(presence.closeRoom).not.toHaveBeenCalled();
    });

    it('reclaims the room from the backstop when nobody ever leaves', async () => {
      await service.closeGame(GAME_UUID, hostSeat);

      await service.teardownClosedRoom(GAME_UUID);

      expect(presence.closeRoom).toHaveBeenCalledWith(GAME_UUID);
      expect(isHot()).toBe(false);
    });
  });

  describe('a table won outright', () => {
    let hostSeat: string;
    let playerSeat: string;

    beforeEach(async () => {
      // Two stacks at the table, so a single all-in can leave only one.
      rows[2].balance = 0;
      rows[3].balance = 0;

      hostSeat = (
        await service.createGame(OWNER_UUID, {
          name: GAME_NAME,
          mode: GameMode.Poker,
        })
      ).participantId;
      playerSeat = (await service.joinGame(GAME_UUID, { displayName: 'Bob' }))
        .participantId;
    });

    /** Deals a hand and gets both stacks in the middle. */
    async function allInHeadsUp(): Promise<GameSnapshot> {
      const { snapshot } = await service.startHand(GAME_UUID, hostSeat);
      const shoved = await service.submitAction(
        GAME_UUID,
        handOf(snapshot).betting.activeParticipant!,
        { action: PokerAction.AllIn },
      );
      const called = await service.submitAction(
        GAME_UUID,
        handOf(shoved.snapshot).betting.activeParticipant!,
        { action: PokerAction.Call },
      );
      return called.snapshot;
    }

    it('ends the game once a hand leaves a single stack standing', async () => {
      const showdown = await allInHeadsUp();

      const { snapshot } = await service.declareWinners(
        GAME_UUID,
        hostSeat,
        handOf(showdown).pots.map((pot) => ({
          potId: pot.id,
          winnerParticipantIds: [hostSeat],
        })),
      );

      expect(snapshot.status).toBe(GameSessionStatus.Finished);
      expect(
        snapshot.participants.find((p) => p.id === playerSeat)?.balance,
      ).toBe(0);
      expect(gameSessions.close).toHaveBeenCalledWith(
        session,
        GameSessionStatus.Finished,
      );
      expect(codes.revoke).toHaveBeenCalledWith(GAME_UUID);
      expect(lifecycle.scheduleRoomTeardown).toHaveBeenCalledWith(GAME_UUID);
      // The room stays up for the caller to tell the table it is over.
      expect(presence.closeRoom).not.toHaveBeenCalled();
    });

    it('keeps the game going while two stacks still have chips', async () => {
      const showdown = await allInHeadsUp();

      // A split pot: both players walk away with what they put in.
      const { snapshot } = await service.declareWinners(
        GAME_UUID,
        hostSeat,
        handOf(showdown).pots.map((pot) => ({
          potId: pot.id,
          winnerParticipantIds: [hostSeat, playerSeat],
        })),
      );

      expect(snapshot.status).not.toBe(GameSessionStatus.Finished);
      expect(gameSessions.close).not.toHaveBeenCalled();
      expect(codes.revoke).not.toHaveBeenCalled();
    });
  });

  describe('connection lifecycle', () => {
    beforeEach(async () => {
      await service.createGame(OWNER_UUID, {
        name: GAME_NAME,
        mode: GameMode.Poker,
      });
      // Heating the table started its empty-room clock; start from a clean
      // slate to see what a disconnection does.
      lifecycle.scheduleRoomRelease.mockClear();
    });

    it('starts both clocks when the last socket of a room drops', async () => {
      presence.isRoomEmpty.mockResolvedValue(true);

      await service.onPlayerDisconnected(GAME_UUID, rows[0].uuid);

      expect(lifecycle.schedulePlayerDeparture).toHaveBeenCalledWith(
        GAME_UUID,
        rows[0].uuid,
      );
      expect(lifecycle.scheduleRoomRelease).toHaveBeenCalledWith(GAME_UUID);
    });

    it('tells the table immediately, without waiting out the grace period', async () => {
      // `connected` flips the moment the socket goes; the 15s job decides
      // whether they *left*, not whether they are currently there.
      await service.onPlayerDisconnected(GAME_UUID, rows[0].uuid);

      expect(presence.broadcast).toHaveBeenCalledWith(
        GAME_UUID,
        'game:participant_disconnected',
        expect.objectContaining({ participantId: rows[0].uuid }),
      );
    });

    it('starts only the player clock while others are still connected', async () => {
      presence.isRoomEmpty.mockResolvedValue(false);

      await service.onPlayerDisconnected(GAME_UUID, rows[0].uuid);

      expect(lifecycle.schedulePlayerDeparture).toHaveBeenCalled();
      expect(lifecycle.scheduleRoomRelease).not.toHaveBeenCalled();
    });

    it('calls both clocks off and slides the code when someone connects', async () => {
      await service.onPlayerConnected(GAME_UUID, rows[0].uuid);

      expect(lifecycle.cancelRoomRelease).toHaveBeenCalledWith(GAME_UUID);
      expect(lifecycle.cancelPlayerDeparture).toHaveBeenCalledWith(
        GAME_UUID,
        rows[0].uuid,
      );
      expect(codes.touch).toHaveBeenCalledWith(GAME_UUID);
    });
  });

  describe('cooling down (releaseEmptyRoom)', () => {
    beforeEach(async () => {
      await service.createGame(OWNER_UUID, {
        name: GAME_NAME,
        mode: GameMode.Poker,
      });
    });

    it('retires the code without touching the game', async () => {
      await service.releaseEmptyRoom(GAME_UUID);

      expect(isHot()).toBe(false);
      expect(presence.closeRoom).toHaveBeenCalledWith(GAME_UUID);
      // The temperature is internal: the game, its status and its stored
      // state are left as they were.
      expect(gameSessions.close).not.toHaveBeenCalled();
      expect(gameSessions.setStatus).not.toHaveBeenCalled();
      expect(gameSessions.syncBalances).not.toHaveBeenCalled();
      expect(session.status).toBe(GameSessionStatus.Lobby);
      expect(session.closedAt).toBeNull();
      expect(session.runtimeState).not.toBeNull();
    });

    it('leaves a RUNNING game RUNNING', async () => {
      await service.joinGame(GAME_UUID, { displayName: 'Bob' });
      await service.startHand(GAME_UUID, rows[0].uuid);
      session.status = GameSessionStatus.Running;
      gameSessions.setStatus.mockClear();

      await service.releaseEmptyRoom(GAME_UUID);

      expect(session.status).toBe(GameSessionStatus.Running);
      expect(gameSessions.setStatus).not.toHaveBeenCalled();
    });

    it('leaves a room somebody came back to while the job was queued', async () => {
      presence.isRoomEmpty.mockResolvedValue(false);

      await service.releaseEmptyRoom(GAME_UUID);

      expect(isHot()).toBe(true);
      expect(presence.closeRoom).not.toHaveBeenCalled();
    });

    it('tells nobody, because there is nobody left to tell', async () => {
      presence.broadcast.mockClear();

      await service.releaseEmptyRoom(GAME_UUID);

      expect(presence.broadcast).not.toHaveBeenCalled();
    });

    it('heats the table again, with a fresh code, on its next use', async () => {
      await service.releaseEmptyRoom(GAME_UUID);
      codes.issue.mockClear();
      lifecycle.scheduleRoomRelease.mockClear();

      const snapshot = await service.ensureRoomOpen(GAME_UUID);

      expect(isHot()).toBe(true);
      expect(snapshot.joinCode).toBe(JOIN_CODE);
      expect(snapshot.participants).toHaveLength(rows.length);
      expect(codes.issue).toHaveBeenCalledWith(GAME_UUID);
      // Nobody may be connected yet: the empty-room clock starts again.
      expect(lifecycle.scheduleRoomRelease).toHaveBeenCalledWith(GAME_UUID);
    });

    it('slides the code of a table in use, without minting another', async () => {
      codes.issue.mockClear();
      lifecycle.scheduleRoomRelease.mockClear();

      await service.ensureRoomOpen(GAME_UUID);

      expect(codes.touch).toHaveBeenCalledWith(GAME_UUID);
      expect(codes.issue).not.toHaveBeenCalled();
      expect(lifecycle.scheduleRoomRelease).not.toHaveBeenCalled();
    });

    it('resumes a hand in progress exactly where it stopped', async () => {
      const player = await service.joinGame(GAME_UUID, { displayName: 'Bob' });
      const hostSeat = rows[0].uuid;
      await service.startHand(GAME_UUID, hostSeat);
      const actor = handOf(await service.ensureRoomOpen(GAME_UUID)).betting
        .activeParticipant!;
      const before = handOf(
        (
          await service.submitAction(GAME_UUID, actor, {
            action: PokerAction.Call,
          })
        ).snapshot,
      );

      await service.releaseEmptyRoom(GAME_UUID);
      const after = handOf(await service.ensureRoomOpen(GAME_UUID));

      expect(after.id).toBe(before.id);
      expect(after.pots).toEqual(before.pots);
      expect(after.betting.activeParticipant).toBe(
        before.betting.activeParticipant,
      );
      expect(player.participantId).toBeDefined();
    });
  });

  describe('sweepIdleRooms', () => {
    beforeEach(async () => {
      await service.createGame(OWNER_UUID, {
        name: GAME_NAME,
        mode: GameMode.Poker,
      });
    });

    /** Older than the threshold the sweep measures silence against. */
    const wentQuietLongAgo = () => {
      hot!.lastUsedAt = Date.now() - 2 * 60 * 60 * 1000;
    };

    it('cools down a table left hot by a lost release job', async () => {
      wentQuietLongAgo();
      presence.isRoomEmpty.mockResolvedValue(true);

      await expect(service.sweepIdleRooms()).resolves.toBe(1);
      expect(isHot()).toBe(false);
      // Cooling a table down, not ending a game.
      expect(gameSessions.close).not.toHaveBeenCalled();
      expect(session.closedAt).toBeNull();
    });

    it('keeps the code of a table with players in it, however idle', async () => {
      wentQuietLongAgo();
      presence.isRoomEmpty.mockResolvedValue(false);
      codes.touch.mockClear();

      await expect(service.sweepIdleRooms()).resolves.toBe(0);
      expect(isHot()).toBe(true);
      expect(codes.touch).toHaveBeenCalledWith(GAME_UUID);
    });

    it('leaves a room that only just emptied to its grace period', async () => {
      presence.isRoomEmpty.mockResolvedValue(true);
      lifecycle.scheduleRoomRelease.mockClear();

      await expect(service.sweepIdleRooms()).resolves.toBe(0);
      expect(isHot()).toBe(true);
      // …but makes sure that grace period is actually running.
      expect(lifecycle.scheduleRoomRelease).toHaveBeenCalledWith(GAME_UUID);
    });

    it('forgets a table whose code expired on its own', async () => {
      codes.isHot.mockResolvedValueOnce(false);

      await expect(service.sweepIdleRooms()).resolves.toBe(0);
      expect(codes.revoke).toHaveBeenCalledWith(GAME_UUID);
      expect(presence.isRoomEmpty).not.toHaveBeenCalled();
    });

    it('tears down an ended table nobody is reading the recap of', async () => {
      await service.closeGame(GAME_UUID, rows[0].uuid);
      // Revoked on close, but still listed: say the removal from the set
      // was lost.
      hot = { lastUsedAt: Date.now() };
      presence.isRoomEmpty.mockResolvedValue(true);

      await expect(service.sweepIdleRooms()).resolves.toBe(1);
      expect(isHot()).toBe(false);
      expect(presence.closeRoom).toHaveBeenCalledWith(GAME_UUID);
    });
  });

  describe('the games quota', () => {
    it("hands the owner's plan limit to the creation", async () => {
      await service.createGame(OWNER_UUID, {
        name: GAME_NAME,
        mode: GameMode.Poker,
      });

      expect(gameSessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ uuid: OWNER_UUID }),
        expect.anything(),
        GAME_NAME,
        3,
      );
    });

    it('opens no table when the quota refuses the creation', async () => {
      gameSessions.create.mockRejectedValue(
        new ForbiddenException('Your plan allows 3 games at once'),
      );

      await expect(
        service.createGame(OWNER_UUID, {
          name: GAME_NAME,
          mode: GameMode.Poker,
        }),
      ).rejects.toThrow(ForbiddenException);
      expect(codes.issue).not.toHaveBeenCalled();
    });
  });

  describe('listMyGames', () => {
    const query: ListMyGamesQuery = {
      scope: GameListScope.Active,
      offset: 0,
      limit: 20,
      order: SortOrder.Asc,
    };

    it('lists the games by status, with the quota they use', async () => {
      rows[1].claimedBy = 'anon:someone';
      rows[1].displayName = 'Bob';

      const listed = await service.listMyGames(OWNER_UUID, query);

      expect(gameSessions.listForUser).toHaveBeenCalledWith(OWNER_UUID, query);
      expect(listed.total).toBe(1);
      expect(listed.activeGames).toEqual({ count: 1, max: 3 });
      const { players, ...item } = listed.items[0];
      expect(item).toEqual({
        id: GAME_UUID,
        name: GAME_NAME,
        mode: GameMode.Poker,
        status: GameSessionStatus.Lobby,
        owned: true,
        seatCount: 4,
        playerCount: 1,
        createdAt: session.createdAt,
        lastActivityAt: session.lastActivityAt,
        closedAt: null,
      });
      expect(players).toMatchObject([
        {
          id: rows[1].uuid,
          claimed: true,
          displayName: 'Bob',
          avatarUrl: null,
        },
        ...[0, 2, 3].map((index) => ({
          id: rows[index].uuid,
          claimed: false,
          avatarUrl: null,
        })),
      ]);
    });

    it('previews the claimed seats before the free ones', async () => {
      rows[3].claimedBy = 'anon:late';

      const [item] = (await service.listMyGames(OWNER_UUID, query)).items;

      expect(item.players.map((player) => player.id)).toEqual(
        [3, 0, 1, 2].map((index) => rows[index].uuid),
      );
      expect(item.players.map((player) => player.claimed)).toEqual([
        true,
        false,
        false,
        false,
      ]);
    });

    it('previews the first players, with their names and avatars', async () => {
      const aliceUuid = '44444444-4444-4444-8444-444444444444';
      const alice = {
        uuid: aliceUuid,
        displayName: 'Alice',
        username: 'alice',
      };
      users.findUsersByUuids.mockResolvedValue([alice]);
      users.buildAvatarUrl.mockResolvedValue('https://storage.test/alice');
      rows.push(
        ...seatRows().map((row, index) => ({ ...row, seatIndex: 4 + index })),
      );
      rows.forEach((row, index) => (row.claimedBy = `anon:${index}`));
      rows[0].claimedBy = aliceUuid;
      rows[2].displayName = 'Carol';
      rows[2].avatar = {
        load: () => Promise.resolve({ uuid: 'carol-avatar' } as File),
      } as unknown as GameParticipant['avatar'];

      const [item] = (await service.listMyGames(OWNER_UUID, query)).items;

      expect(users.findUsersByUuids).toHaveBeenCalledWith(
        expect.arrayContaining([aliceUuid]),
      );
      expect(item.playerCount).toBe(8);
      expect(item.players.map((player) => player.id)).toEqual(
        rows.slice(0, 4).map((row) => row.uuid),
      );
      expect(item.players[0]).toMatchObject({
        displayName: 'Alice',
        avatarUrl: 'https://storage.test/alice',
      });
      expect(item.players[2]).toMatchObject({
        displayName: 'Carol',
        avatarUrl: 'https://storage.test/carol-avatar',
      });
    });

    it('marks a game the user only holds a seat in', async () => {
      const listed = await service.listMyGames(
        '33333333-3333-4333-8333-333333333333',
        query,
      );

      expect(listed.items[0].owned).toBe(false);
    });

    it('reports no limit for a plan without one', async () => {
      users.getUserByUuid.mockResolvedValue({
        uuid: OWNER_UUID,
        plan: Plan.Premium,
      });

      const listed = await service.listMyGames(OWNER_UUID, query);

      expect(listed.activeGames.max).toBeNull();
    });

    it('never heats a table to list it', async () => {
      await service.listMyGames(OWNER_UUID, query);

      expect(codes.heatUp).not.toHaveBeenCalled();
      expect(codes.issue).not.toHaveBeenCalled();
    });
  });

  describe('abandonGame', () => {
    beforeEach(async () => {
      await service.createGame(OWNER_UUID, {
        name: GAME_NAME,
        mode: GameMode.Poker,
      });
    });

    it('ends the game as ABANDONED and retires its code', async () => {
      const item = await service.abandonGame(GAME_UUID, OWNER_UUID);

      expect(gameSessions.close).toHaveBeenCalledWith(
        session,
        GameSessionStatus.Abandoned,
      );
      expect(item.status).toBe(GameSessionStatus.Abandoned);
      expect(isHot()).toBe(false);
      expect(lifecycle.scheduleRoomTeardown).toHaveBeenCalledWith(GAME_UUID);
    });

    it('gives the chips of a hand in progress back', async () => {
      const guest = await service.joinGame(GAME_UUID, { displayName: 'Bob' });
      await service.startHand(GAME_UUID, rows[0].uuid);
      gameSessions.syncBalances.mockClear();

      await service.abandonGame(GAME_UUID, OWNER_UUID);

      const [[, balances]] = gameSessions.syncBalances.mock.calls as [
        [GameSession, Map<string, number>],
      ];
      expect(balances.get(guest.participantId)).toBe(1000);
      expect(balances.get(rows[0].uuid)).toBe(1000);
    });

    it('tells whoever is still at the table that it is over', async () => {
      presence.isRoomEmpty.mockResolvedValue(false);

      await service.abandonGame(GAME_UUID, OWNER_UUID);

      expect(presence.broadcast).toHaveBeenCalledWith(
        GAME_UUID,
        GameServerEvent.SessionClosed,
        expect.objectContaining({ status: GameSessionStatus.Abandoned }),
      );
    });

    it('refuses anyone but the owner', async () => {
      await expect(
        service.abandonGame(GAME_UUID, '33333333-3333-4333-8333-333333333333'),
      ).rejects.toThrow(ForbiddenException);
      expect(gameSessions.close).not.toHaveBeenCalled();
    });

    it('refuses a game that is already over', async () => {
      await service.abandonGame(GAME_UUID, OWNER_UUID);

      await expect(service.abandonGame(GAME_UUID, OWNER_UUID)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('resolveCode', () => {
    it('returns the same null for an unknown code and an expired one', async () => {
      codes.resolve.mockResolvedValue(null);

      expect(await service.resolveCode('000000')).toBeNull();
      expect(await service.resolveCode('999999')).toBeNull();
    });
  });

  describe('publicRoomView', () => {
    it('shows the name, status and fill level — and not the uuid', async () => {
      rows[0].claimedBy = OWNER_UUID;

      const view = await service.publicRoomView(GAME_UUID);

      expect(view).toEqual({
        name: GAME_NAME,
        mode: GameMode.Poker,
        status: GameSessionStatus.Lobby,
        playerCount: 1,
        seatCount: 4,
      });
      expect(Object.values(view)).not.toContain(GAME_UUID);
    });
  });

  describe('snapshots', () => {
    it('never carries the identity holding a seat', async () => {
      const { snapshot } = await service.createGame(OWNER_UUID, {
        name: GAME_NAME,
        mode: GameMode.Poker,
      });

      // A snapshot reaches every socket in the room. Before player tokens, it
      // carried each seat's externalId — a signed-in player's user uuid — and
      // anyone at the table could replay it to act as them.
      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain(OWNER_UUID);
      for (const seat of snapshot.participants) {
        expect(seat).not.toHaveProperty('controller');
      }
    });

    it('marks who is connected without touching who holds the seat', async () => {
      const { snapshot: before, participantId } = await service.createGame(
        OWNER_UUID,
        { name: GAME_NAME, mode: GameMode.Poker },
      );
      expect(
        before.participants.find((p) => p.id === participantId)?.connected,
      ).toBe(false);

      presence.connectedParticipants.mockResolvedValue(
        new Set([participantId]),
      );
      const after = await service.ensureRoomOpen(GAME_UUID);

      const host = after.participants.find((p) => p.id === participantId);
      expect(host?.connected).toBe(true);
      expect(host?.claimed).toBe(true);
    });
  });
  describe('setSeatAvatar', () => {
    const upload = { originalname: 'me.jpg' } as Express.Multer.File;

    beforeEach(async () => {
      await service.createGame(OWNER_UUID, {
        name: GAME_NAME,
        mode: GameMode.Poker,
      });
    });

    it('puts the avatar on the seat and tells the rest of the table', async () => {
      const { participantId } = await service.joinGame(GAME_UUID, {
        displayName: 'Bob',
      });

      const snapshot = await service.setSeatAvatar(
        GAME_UUID,
        participantId,
        upload,
      );

      const bob = snapshot.participants.find((p) => p.id === participantId);
      expect(bob?.avatarUrl).toMatch(/^https:\/\/storage\.test\//);
      expect(presence.broadcast).toHaveBeenCalledWith(
        GAME_UUID,
        GameServerEvent.ParticipantUpdated,
        snapshot,
      );
    });

    it("stores an anonymous player's avatar without an account behind it", async () => {
      const { participantId } = await service.joinGame(GAME_UUID, {});

      await service.setSeatAvatar(GAME_UUID, participantId, upload);

      expect(files.create).toHaveBeenCalledWith(upload, undefined);
    });

    it('credits the file to the account holding the seat', async () => {
      const userUuid = '55555555-5555-4555-8555-555555555555';
      const account = { uuid: userUuid, username: 'carol' };
      users.findUserByUuid.mockResolvedValue(account);
      const { participantId } = await service.joinGame(GAME_UUID, {}, userUuid);

      await service.setSeatAvatar(GAME_UUID, participantId, upload);

      expect(files.create).toHaveBeenCalledWith(upload, account);
    });

    it("shows the seat's avatar over the account's own", async () => {
      const userUuid = '55555555-5555-4555-8555-555555555555';
      users.findUserByUuid.mockResolvedValue({
        uuid: userUuid,
        username: 'carol',
      });
      users.buildAvatarUrl.mockResolvedValue('https://storage.test/avatar');
      const { participantId } = await service.joinGame(GAME_UUID, {}, userUuid);

      const snapshot = await service.setSeatAvatar(
        GAME_UUID,
        participantId,
        upload,
      );

      const carol = snapshot.participants.find((p) => p.id === participantId);
      expect(carol?.avatarUrl).not.toBe('https://storage.test/avatar');
    });

    it("falls back to the account avatar once the seat's is taken off", async () => {
      const userUuid = '55555555-5555-4555-8555-555555555555';
      users.findUserByUuid.mockResolvedValue({
        uuid: userUuid,
        username: 'carol',
      });
      users.buildAvatarUrl.mockResolvedValue('https://storage.test/avatar');
      const { participantId } = await service.joinGame(GAME_UUID, {}, userUuid);
      await service.setSeatAvatar(GAME_UUID, participantId, upload);

      const snapshot = await service.setSeatAvatar(
        GAME_UUID,
        participantId,
        null,
      );

      expect(files.create).toHaveBeenCalledTimes(1);
      const carol = snapshot.participants.find((p) => p.id === participantId);
      expect(carol?.avatarUrl).toBe('https://storage.test/avatar');
    });

    it('refuses a seat that is not at this table', async () => {
      await expect(
        service.setSeatAvatar(GAME_UUID, crypto.randomUUID(), upload),
      ).rejects.toThrow(NotFoundException);
      expect(files.create).not.toHaveBeenCalled();
    });

    it('refuses a closed session', async () => {
      await service.closeGame(
        GAME_UUID,
        rows.find((r) => r.role === ParticipantRole.Host)!.uuid,
      );

      await expect(
        service.setSeatAvatar(GAME_UUID, rows[0].uuid, upload),
      ).rejects.toThrow(BadRequestException);
    });
  });
});
