import type { File } from '@entities/file.entity';
import type { GameParticipant } from '@entities/game/game-participant.entity';
import type { GameSession } from '@entities/game/game-session.entity';
import type { User } from '@entities/user.entity';
import { CreateRequestContext, MikroORM } from '@mikro-orm/core';
import { FilesService } from '@modules/files/files.service';
import { GameCodesService } from '@modules/game-core/game-codes.service';
import * as Constants from '@modules/game-core/game-core.constants';
import { GameLifecycleService } from '@modules/game-core/game-lifecycle.service';
import { GAME_MODES, defaultConfigFor } from '@modules/game-core/game-modes';
import { GamePresenceService } from '@modules/game-core/game-presence.service';
import { GameRuntimeService } from '@modules/game-core/game-runtime.service';
import type {
  RawParticipantSnapshot,
  RuntimeSnapshot,
} from '@modules/game-core/game-runtime.snapshot';
import { GameSessionsService } from '@modules/game-core/game-sessions.service';
import { GameStateService } from '@modules/game-core/game-state.service';
import { GameTokensService } from '@modules/game-core/game-tokens.service';
import { PlanAccess } from '@modules/plans/plans.access';
import { UsersService } from '@modules/users/users.service';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  LIST_GAMES_PLAYERS_PREVIEW,
  MAX_SEATS,
  MIN_SEATS,
} from '@tokenizer/shared/constants/games.constants';
import { DELETED_USER_CLAIM } from '@tokenizer/shared/constants/users.constants';
import { gameConfigSchema } from '@tokenizer/shared/schemas';
import {
  GameMode,
  GameServerEvent,
  GameSessionStatus,
  Plan,
  type ClaimSeatData,
  type CreateGameSessionData,
  type GameConfig,
  type GameListItem,
  type GameListPlayer,
  type GameModeDescriptor,
  type GameResolution,
  type GameSnapshot,
  type HandResolution,
  type ListMyGamesQuery,
  type ListMyGamesResponse,
  type ParticipantSnapshot,
  type PotAward,
  type PublicRoomView,
  type RoundResolution,
  type SubmitActionData,
  type UpdateSeatData,
} from '@tokenizer/shared/types';
import { randomUUID } from 'crypto';
import { z } from 'zod';
// Loads the `Express.Multer` global augmentation shipped by @types/multer.
import 'multer';

export interface JoinResult {
  snapshot: GameSnapshot;
  token: string;
  participantId: string;
}

interface RoomView {
  snapshot: RuntimeSnapshot;
  canAddSeat: boolean;
}

@Injectable()
export class GameRoomsService {
  private readonly logger = new Logger(GameRoomsService.name);

  constructor(
    private readonly orm: MikroORM,
    private readonly gameSessionsService: GameSessionsService,
    private readonly usersService: UsersService,
    private readonly runtime: GameRuntimeService,
    private readonly state: GameStateService,
    private readonly codes: GameCodesService,
    private readonly presence: GamePresenceService,
    private readonly lifecycle: GameLifecycleService,
    private readonly tokens: GameTokensService,
    private readonly filesService: FilesService,
  ) {}

  @CreateRequestContext()
  async createGame(
    ownerUuid: string,
    data: CreateGameSessionData,
  ): Promise<JoinResult> {
    if (!z.uuid().safeParse(ownerUuid).success) {
      throw new BadRequestException(
        'Creating a game requires an authenticated user uuid',
      );
    }

    const owner = await this.usersService.getUserByUuid(ownerUuid);
    const access = PlanAccess.of(owner.plan);

    if (!access.allowsMode(data.mode)) {
      throw new ForbiddenException(
        `Your plan does not include ${data.mode.toLowerCase()}`,
      );
    }

    const defaults = defaultConfigFor(data.mode);
    const gameConfig: GameConfig = gameConfigSchema.parse(
      data.config ??
        (data.seats
          ? { ...defaults, seating: { ...defaults.seating, seats: data.seats } }
          : defaults),
    );

    this.assertSeatBounds(gameConfig.seating.seats.length);

    if (!access.allowsSeats(gameConfig.seating.seats.length)) {
      throw new ForbiddenException(
        `Your plan allows at most ${access.maxSeats} seats`,
      );
    }

    const { session } = await this.gameSessionsService.create(
      owner,
      gameConfig,
      data.name,
      access.maxActiveGames,
    );

    // The game is built from the rows just written, on its first load.
    const {
      result: participantId,
      session: locked,
      view,
    } = await this.inRoom(session.uuid, async (locked) => {
      const { participantId } = this.runtime.claimSeat(locked.uuid, {
        holderId: owner.uuid,
        seatIndex: 0,
      });
      await this.seat(locked, participantId, owner.uuid);
      return participantId;
    });
    return this.joinResult(locked, participantId, view);
  }

  @CreateRequestContext()
  async listMyGames(
    userUuid: string,
    query: ListMyGamesQuery,
  ): Promise<ListMyGamesResponse> {
    const user = await this.usersService.getUserByUuid(userUuid);
    const max = PlanAccess.of(user.plan).maxActiveGames;
    const [{ items, total }, count] = await Promise.all([
      this.gameSessionsService.listForUser(userUuid, query),
      this.gameSessionsService.countActive(userUuid),
    ]);

    return {
      items: await this.listItemsOf(items, userUuid),
      total,
      activeGames: { count, max: Number.isFinite(max) ? max : null },
    };
  }

  @CreateRequestContext()
  async abandonGame(gameUuid: string, userUuid: string): Promise<GameListItem> {
    const { session, view } = await this.state.withRoom(
      gameUuid,
      async (session) => {
        if (session.owner?.uuid !== userUuid) {
          throw new ForbiddenException('Only the owner can abandon this game');
        }
        if (!session.isOpen) {
          throw new BadRequestException(`Game session ${gameUuid} is closed`);
        }
        await this.endSession(gameUuid, session, GameSessionStatus.Abandoned);
        return { session, view: this.view(gameUuid) };
      },
    );

    this.logger.log(`Session ${gameUuid} abandoned by its owner`);
    if (!(await this.presence.isRoomEmpty(gameUuid))) {
      this.presence.broadcast(
        gameUuid,
        GameServerEvent.SessionClosed,
        await this.finalize(view, session),
      );
    }
    const [item] = await this.listItemsOf([session], userUuid);
    return item;
  }

  listModes(): Record<GameMode, GameModeDescriptor> {
    return GAME_MODES;
  }

  async resolveCode(code: string): Promise<Nullable<string>> {
    return this.codes.resolve(code);
  }

  @CreateRequestContext()
  async publicRoomView(gameUuid: string): Promise<PublicRoomView> {
    const session =
      await this.gameSessionsService.getGameSessionByUuid(gameUuid);
    const seats = session.participants.getItems();

    return {
      name: session.name,
      mode: gameConfigSchema.parse(session.config).mode,
      status: session.status,
      playerCount: seats.filter((p) => p.claimedBy !== null).length,
      seatCount: seats.length,
    };
  }

  @CreateRequestContext()
  async ensureRoomOpen(gameUuid: string): Promise<GameSnapshot> {
    const { session, view } = await this.inRoom(gameUuid, () =>
      Promise.resolve(),
    );
    return this.finalize(view, session);
  }

  private async inRoom<T>(
    gameUuid: string,
    fn: (session: GameSession) => Promise<T>,
  ): Promise<{ result: T; session: GameSession; view: RoomView }> {
    return this.state.withRoom(gameUuid, async (session) => {
      if (!session.isOpen) {
        throw new BadRequestException(`Game session ${gameUuid} is closed`);
      }
      await this.heatUp(gameUuid);
      const result = await fn(session);
      return { result, session, view: this.view(gameUuid) };
    });
  }

  private async heatUp(gameUuid: string): Promise<void> {
    if (await this.codes.heatUp(gameUuid)) {
      await this.lifecycle.scheduleRoomRelease(gameUuid);
    }
  }

  private view(gameUuid: string): RoomView {
    return {
      snapshot: this.runtime.snapshot(gameUuid),
      canAddSeat: this.runtime.canAddSeat(gameUuid),
    };
  }

  @CreateRequestContext()
  async joinGame(
    gameUuid: string,
    data: ClaimSeatData,
    userUuid?: string,
  ): Promise<JoinResult> {
    const {
      result: participantId,
      session,
      view,
    } = await this.inRoom(gameUuid, async (session) => {
      if (data.token) {
        const { participantId } = this.tokens.verify(data.token, gameUuid);
        const seat = session.participants
          .getItems()
          .find((p) => p.uuid === participantId);
        if (!seat) throw new NotFoundException('Seat not found in this game');

        if (data.displayName !== undefined) {
          this.runtime.updateSeat(gameUuid, {
            participantId,
            displayName: data.displayName,
          });
          await this.gameSessionsService.updateSeat(seat, data.displayName);
        }
        await this.seat(session, participantId, seat.claimedBy ?? undefined);
        return participantId;
      }

      const holderId = userUuid ?? `anon:${randomUUID()}`;
      const existing = this.runtime.findSeatByHolder(gameUuid, holderId);
      if (existing) {
        await this.seat(session, existing, holderId);
        return existing;
      }

      const seatIndex = data.openExtraSeat
        ? this.runtime.seatIndexOf(gameUuid, await this.openSeatFor(session))
        : data.seatIndex;

      const { participantId } = this.runtime.claimSeat(gameUuid, {
        holderId,
        displayName: data.displayName,
        seatIndex,
      });

      const row = session.participants
        .getItems()
        .find((p) => p.uuid === participantId);
      if (row) {
        await this.gameSessionsService.claim(row, holderId, data.displayName);
      }

      await this.seat(session, participantId, holderId);
      return participantId;
    });

    return this.joinResult(session, participantId, view);
  }

  @CreateRequestContext()
  async updateSeat(
    gameUuid: string,
    participantId: string,
    data: UpdateSeatData,
  ): Promise<GameSnapshot> {
    const { session, view } = await this.inRoom(gameUuid, async (session) => {
      this.runtime.updateSeat(gameUuid, {
        participantId,
        displayName: data.displayName,
      });

      const row = session.participants
        .getItems()
        .find((p) => p.uuid === participantId);
      if (row) await this.gameSessionsService.updateSeat(row, data.displayName);
    });
    return this.finalize(view, session);
  }

  @CreateRequestContext()
  async setSeatAvatar(
    gameUuid: string,
    participantId: string,
    upload: Nullable<Express.Multer.File>,
  ): Promise<GameSnapshot> {
    const session = await this.loadPlayableSession(gameUuid);
    const row = session.participants
      .getItems()
      .find((p) => p.uuid === participantId);
    if (!row) throw new NotFoundException('Seat not found in this game');

    // The transfer to storage runs before the table is locked: it is slow, and
    // the avatar lives on the row, not in the runtime.
    let avatar: Nullable<File> = null;
    if (upload) {
      const account =
        row.claimedBy && z.uuid().safeParse(row.claimedBy).success
          ? await this.usersService.findUserByUuid(row.claimedBy)
          : null;
      avatar = await this.filesService.create(upload, account ?? undefined);
    }
    const { session: locked, view } = await this.inRoom(
      gameUuid,
      async (locked) => {
        const seat = locked.participants
          .getItems()
          .find((p) => p.uuid === participantId);
        if (!seat) throw new NotFoundException('Seat not found in this game');
        await this.gameSessionsService.setAvatar(seat, avatar);
      },
    );
    const snapshot = await this.finalize(view, locked);
    this.presence.broadcast(
      gameUuid,
      GameServerEvent.ParticipantUpdated,
      snapshot,
    );
    return snapshot;
  }

  private assertSeatBounds(seatCount: number): void {
    if (seatCount < MIN_SEATS) {
      throw new BadRequestException(
        `A table needs at least ${MIN_SEATS} seats`,
      );
    }
    if (seatCount > MAX_SEATS) {
      throw new BadRequestException(
        `A table cannot hold more than ${MAX_SEATS} seats`,
      );
    }
  }

  private async openSeatFor(session: GameSession): Promise<string> {
    const gameUuid = session.uuid;
    this.runtime.assertCanAddSeat(gameUuid);

    const seatCount = session.participants.getItems().length;
    this.assertSeatBounds(seatCount + 1);

    const access = this.ownerAccess(session);
    if (!access.allowsSeats(seatCount + 1)) {
      throw new ForbiddenException(
        `This table cannot grow past ${access.maxSeats} seats`,
      );
    }

    const config = gameConfigSchema.parse(session.config);
    const seatIndex = seatCount;
    const row = await this.gameSessionsService.addParticipant(
      session,
      seatIndex,
      `Seat ${seatIndex + 1}`,
      config.seating.defaultInitialBalance,
    );

    this.runtime.addSeat(gameUuid, {
      id: row.uuid,
      displayName: row.displayName ?? `Seat ${seatIndex + 1}`,
      initialBalance: row.initialBalance,
    });

    return row.uuid;
  }

  @CreateRequestContext()
  async startHand(
    gameUuid: string,
    participantId: string,
  ): Promise<{ snapshot: GameSnapshot; resolution?: HandResolution }> {
    const {
      result: resolution,
      session,
      view,
    } = await this.inRoom(gameUuid, async (session) => {
      this.assertHost(gameUuid, participantId);

      const { resolution } = this.runtime.startHand(gameUuid);
      await this.gameSessionsService.setStatus(
        session,
        GameSessionStatus.Running,
      );
      if (resolution) await this.persistBalances(gameUuid, session);
      await this.endIfDecided(gameUuid, session);
      return resolution;
    });

    return { resolution, snapshot: await this.finalize(view, session) };
  }

  @CreateRequestContext()
  async startRound(
    gameUuid: string,
    participantId: string,
  ): Promise<GameSnapshot> {
    const { session, view } = await this.inRoom(gameUuid, async (session) => {
      this.assertHost(gameUuid, participantId);

      this.runtime.startRound(gameUuid);
      await this.gameSessionsService.setStatus(
        session,
        GameSessionStatus.Running,
      );
      await this.persistBalances(gameUuid, session);
    });

    return this.finalize(view, session);
  }

  @CreateRequestContext()
  async submitAction(
    gameUuid: string,
    participantId: string,
    data: SubmitActionData,
  ): Promise<{ snapshot: GameSnapshot; resolution?: GameResolution }> {
    // Read once, before the table is locked: it asks every instance, and the
    // runtime asks synchronously.
    const connected = await this.presence.connectedParticipants(gameUuid);
    const {
      result: resolution,
      session,
      view,
    } = await this.inRoom(gameUuid, async (session) => {
      const { resolution } = this.runtime.submitAction(
        gameUuid,
        participantId,
        data,
        (id) => connected.has(id),
      );

      if (resolution) await this.persistBalances(gameUuid, session);
      await this.endIfDecided(gameUuid, session);
      return resolution;
    });

    return { resolution, snapshot: await this.finalize(view, session) };
  }

  @CreateRequestContext()
  async declareWinners(
    gameUuid: string,
    participantId: string,
    awards: PotAward[],
  ): Promise<{ snapshot: GameSnapshot; resolution: HandResolution }> {
    const {
      result: resolution,
      session,
      view,
    } = await this.inRoom(gameUuid, async (session) => {
      this.assertHost(gameUuid, participantId);

      const { resolution } = this.runtime.declareWinners(gameUuid, awards);
      await this.persistBalances(gameUuid, session);
      await this.endIfDecided(gameUuid, session);
      return resolution;
    });

    return { resolution, snapshot: await this.finalize(view, session) };
  }

  @CreateRequestContext()
  async resolveRound(
    gameUuid: string,
    participantId: string,
    winnerParticipantIds: string[] = [],
  ): Promise<{ snapshot: GameSnapshot; resolution: RoundResolution }> {
    const {
      result: resolution,
      session,
      view,
    } = await this.inRoom(gameUuid, async (session) => {
      this.assertHost(gameUuid, participantId);

      const { resolution } = this.runtime.resolveRound(
        gameUuid,
        winnerParticipantIds,
      );
      await this.persistBalances(gameUuid, session);
      return resolution;
    });

    return { resolution, snapshot: await this.finalize(view, session) };
  }

  @CreateRequestContext()
  async closeGame(
    gameUuid: string,
    participantId: string,
  ): Promise<GameSnapshot> {
    const { session, view } = await this.inRoom(gameUuid, async (session) => {
      this.assertHost(gameUuid, participantId);
      await this.endSession(gameUuid, session);
    });

    this.logger.log(`Session ${gameUuid} ended by its host`);
    return this.finalize(view, session);
  }

  private async endIfDecided(
    gameUuid: string,
    session: GameSession,
  ): Promise<void> {
    if (!this.runtime.isDecided(gameUuid)) return;

    await this.endSession(gameUuid, session);
    this.logger.log(`Session ${gameUuid} ended: one stack left standing`);
  }

  private async endSession(
    gameUuid: string,
    session: GameSession,
    status: GameSessionStatus = GameSessionStatus.Finished,
  ): Promise<void> {
    const snapshot = this.runtime.closeSession(gameUuid);
    await this.gameSessionsService.syncBalances(session, balancesOf(snapshot));
    await this.gameSessionsService.close(session, status);

    await this.lifecycle.cancelRoomRelease(gameUuid);
    await this.codes.revoke(gameUuid);
    await this.lifecycle.scheduleRoomTeardown(gameUuid);
  }

  async teardownClosedRoom(gameUuid: string): Promise<void> {
    await this.cancelRoomClocks(gameUuid);
    await this.codes.revoke(gameUuid);
    this.presence.closeRoom(gameUuid);
    this.logger.log(`Room for the ended session ${gameUuid} reclaimed`);
  }

  async releaseEmptyRoom(gameUuid: string): Promise<void> {
    // Re-read: somebody may have come back since the clock was started.
    if (!(await this.presence.isRoomEmpty(gameUuid))) return;

    await this.cancelRoomClocks(gameUuid);
    await this.codes.revoke(gameUuid);
    this.presence.closeRoom(gameUuid);
    this.logger.log(
      `Room ${gameUuid} cooled down after an empty grace period; its code is retired`,
    );
  }

  @CreateRequestContext()
  async announceDeparture(
    gameUuid: string,
    participantId: string,
  ): Promise<void> {
    await this.broadcastPresence(
      gameUuid,
      participantId,
      GameServerEvent.ParticipantLeft,
    );
  }

  private async broadcastPresence(
    gameUuid: string,
    participantId: string,
    event: GameServerEvent,
  ): Promise<void> {
    let room: Nullable<{ view: RoomView; session: GameSession }>;
    try {
      room = await this.state.withRoom(gameUuid, (session) =>
        Promise.resolve(
          this.runtime.hasSession(gameUuid)
            ? { view: this.view(gameUuid), session }
            : null,
        ),
      );
    } catch {
      return; // The session is gone; there is no room left to tell.
    }
    if (!room) return;

    const { view, session } = room;
    const snapshot = await this.finalize(view, session);
    this.presence.broadcast(gameUuid, event, { ...snapshot, participantId });
  }

  @CreateRequestContext()
  async sweepIdleRooms(): Promise<number> {
    const threshold = Date.now() - Constants.STALE_SESSION_THRESHOLD_MS;

    let reclaimed = 0;
    for (const { gameUuid, lastUsedAt } of await this.codes.hotGames()) {
      if (!(await this.codes.isHot(gameUuid))) {
        await this.codes.revoke(gameUuid);
        continue;
      }
      if (!(await this.presence.isRoomEmpty(gameUuid))) {
        await this.codes.touch(gameUuid);
        continue;
      }

      if (await this.isFinishedRoom(gameUuid)) {
        await this.teardownClosedRoom(gameUuid);
        reclaimed++;
      } else if (lastUsedAt < threshold) {
        await this.releaseEmptyRoom(gameUuid);
        reclaimed++;
      } else {
        await this.lifecycle.scheduleRoomRelease(gameUuid);
      }
    }

    if (reclaimed) {
      this.logger.warn(
        `Idle sweep reclaimed ${reclaimed} room(s) nobody was connected to`,
      );
    }
    return reclaimed;
  }

  async onPlayerConnected(
    gameUuid: string,
    participantId: string,
  ): Promise<void> {
    await this.lifecycle.cancelRoomRelease(gameUuid);
    await this.lifecycle.cancelPlayerDeparture(gameUuid, participantId);
    await this.codes.touch(gameUuid);
  }

  async onPlayerDisconnected(
    gameUuid: string,
    participantId: string,
  ): Promise<void> {
    if (await this.isFinishedRoom(gameUuid)) {
      if (await this.presence.isRoomEmpty(gameUuid)) {
        await this.lifecycle.cancelRoomTeardown(gameUuid);
        await this.teardownClosedRoom(gameUuid);
      }
      return;
    }

    await this.lifecycle.schedulePlayerDeparture(gameUuid, participantId);
    if (await this.presence.isRoomEmpty(gameUuid)) {
      await this.lifecycle.scheduleRoomRelease(gameUuid);
    }
    await this.announceDisconnect(gameUuid, participantId);
  }

  @CreateRequestContext()
  async announceDisconnect(
    gameUuid: string,
    participantId: string,
  ): Promise<void> {
    await this.broadcastPresence(
      gameUuid,
      participantId,
      GameServerEvent.ParticipantDisconnected,
    );
  }

  @CreateRequestContext()
  private async isFinishedRoom(gameUuid: string): Promise<boolean> {
    try {
      const session =
        await this.gameSessionsService.getGameSessionByUuid(gameUuid);
      return !session.isOpen;
    } catch {
      return true;
    }
  }

  private assertHost(gameUuid: string, participantId: string): void {
    if (!this.runtime.isHost(gameUuid, participantId)) {
      throw new ForbiddenException('Only the host can perform this action');
    }
  }

  private async loadPlayableSession(gameUuid: string): Promise<GameSession> {
    const session =
      await this.gameSessionsService.getGameSessionByUuid(gameUuid);
    if (!session.isOpen) {
      throw new BadRequestException(`Game session ${gameUuid} is closed`);
    }
    return session;
  }

  private async seat(
    session: GameSession,
    participantId: string,
    holderId?: string,
  ): Promise<void> {
    if (holderId) {
      const row = session.participants
        .getItems()
        .find((p) => p.uuid === participantId);
      if (row && !row.claimedBy) {
        await this.gameSessionsService.claim(row, holderId);
      }
    }
  }

  private async joinResult(
    session: GameSession,
    participantId: string,
    view: RoomView,
  ): Promise<JoinResult> {
    return {
      snapshot: await this.finalize(view, session),
      token: this.tokens.issue({ gameUuid: session.uuid, participantId }),
      participantId,
    };
  }

  private async persistBalances(
    gameUuid: string,
    session: GameSession,
  ): Promise<void> {
    const snapshot = this.runtime.snapshot(gameUuid);
    await this.gameSessionsService.syncBalances(session, balancesOf(snapshot));
  }

  private async cancelRoomClocks(gameUuid: string): Promise<void> {
    await this.lifecycle.cancelRoomRelease(gameUuid);
    await this.lifecycle.cancelRoomTeardown(gameUuid);
  }

  private async finalize(
    view: RoomView,
    session: GameSession,
  ): Promise<GameSnapshot> {
    const { snapshot } = view;
    const config = gameConfigSchema.parse(session.config);
    const connected = await this.presence.connectedParticipants(session.uuid);
    const rows = new Map(
      session.participants.getItems().map((row) => [row.uuid, row]),
    );
    const participants = await Promise.all(
      snapshot.participants.map((p) =>
        this.resolveParticipant(p, rows.get(p.id), config, connected),
      ),
    );

    return {
      ...snapshot,
      name: session.name,
      status: session.status,
      joinCode: await this.codes.codeFor(session.uuid),
      participants,
      canAddSeat:
        view.canAddSeat &&
        participants.length < MAX_SEATS &&
        this.ownerAccess(session).allowsSeats(participants.length + 1),
    };
  }

  // What the owner's plan allows the table, a table that lost its owner
  // keeping the free limits.
  private ownerAccess(session: GameSession): PlanAccess {
    return PlanAccess.of(session.owner?.plan ?? Plan.Free);
  }

  private async listItemsOf(
    sessions: GameSession[],
    userUuid: string,
  ): Promise<GameListItem[]> {
    const previews = new Map(
      sessions.map((session) => [
        session.uuid,
        session.participants
          .getItems()
          .toSorted(
            (a, b) =>
              Number(b.claimedBy !== null) - Number(a.claimedBy !== null) ||
              a.seatIndex - b.seatIndex,
          )
          .slice(0, LIST_GAMES_PLAYERS_PREVIEW),
      ]),
    );
    const holders = new Set(
      [...previews.values()]
        .flat()
        .flatMap((row) => (row.claimedBy ? [row.claimedBy] : [])),
    );
    const accounts = new Map(
      (await this.usersService.findUsersByUuids([...holders])).map((user) => [
        user.uuid,
        user,
      ]),
    );

    return Promise.all(
      sessions.map(async (session) => {
        const config = gameConfigSchema.parse(session.config);
        const players = await Promise.all(
          (previews.get(session.uuid) ?? []).map((row) =>
            this.listPlayerOf(row, config, accounts),
          ),
        );
        return listItemOf(session, config, userUuid, players);
      }),
    );
  }

  // Resolved like a seat of the snapshot (`resolveParticipant`), from the
  // rows alone.
  private async listPlayerOf(
    row: GameParticipant,
    config: GameConfig,
    accounts: ReadonlyMap<string, User>,
  ): Promise<GameListPlayer> {
    const account = row.claimedBy ? accounts.get(row.claimedBy) : undefined;
    const avatar = row.avatar ? await row.avatar.load() : null;

    return {
      id: row.uuid,
      claimed: row.claimedBy !== null,
      displayName:
        row.displayName ??
        account?.displayName ??
        account?.username ??
        (row.claimedBy === DELETED_USER_CLAIM ? DELETED_USER_CLAIM : null) ??
        config.seating.seats[row.seatIndex]?.displayName ??
        `Seat ${row.seatIndex + 1}`,
      avatarUrl: avatar
        ? await this.filesService.buildCachedSignedUrl(avatar)
        : account
          ? await this.usersService.buildAvatarUrl(account)
          : null,
    };
  }

  private async resolveParticipant(
    p: RawParticipantSnapshot,
    row: Optional<GameParticipant>,
    config: GameConfig,
    connected: ReadonlySet<string>,
  ): Promise<ParticipantSnapshot> {
    const avatar = row?.avatar ? await row.avatar.load() : null;
    const account =
      p.controller && z.uuid().safeParse(p.controller).success
        ? await this.usersService.findUserByUuid(p.controller)
        : null;

    return {
      id: p.id,
      role: p.role,
      balance: p.balance,
      seatIndex: p.seatIndex,
      status: p.status,
      claimed: p.controller !== null,
      connected: connected.has(p.id),
      displayName:
        p.displayNameOverride ??
        account?.displayName ??
        account?.username ??
        (p.controller === DELETED_USER_CLAIM ? DELETED_USER_CLAIM : null) ??
        config.seating.seats[p.seatIndex]?.displayName ??
        `Seat ${p.seatIndex + 1}`,
      avatarUrl: avatar
        ? await this.filesService.buildCachedSignedUrl(avatar)
        : account
          ? await this.usersService.buildAvatarUrl(account)
          : null,
    };
  }
}

function balancesOf(snapshot: RuntimeSnapshot): Map<string, number> {
  return new Map(snapshot.participants.map((p) => [p.id, p.balance]));
}

function listItemOf(
  session: GameSession,
  config: GameConfig,
  userUuid: string,
  players: GameListPlayer[],
): GameListItem {
  const seats = session.participants.getItems();
  return {
    id: session.uuid,
    name: session.name,
    mode: config.mode,
    status: session.status,
    owned: session.owner?.uuid === userUuid,
    seatCount: seats.length,
    playerCount: seats.filter((p) => p.claimedBy !== null).length,
    players,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    closedAt: session.closedAt,
  };
}
