import type { File } from '@entities/file.entity';
import { GameParticipant } from '@entities/game/game-participant.entity';
import { GameSession } from '@entities/game/game-session.entity';
import { User } from '@entities/user.entity';
import { ref } from '@mikro-orm/core';
import { InjectRepository } from '@mikro-orm/nestjs';
import { EntityManager, EntityRepository } from '@mikro-orm/postgresql';
import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  ACTIVE_GAME_STATUSES,
  LIST_GAMES_DEFAULT_SORT,
  TERMINAL_GAME_STATUSES,
} from '@tokenizer/shared/constants/games.constants';
import {
  GameListScope,
  GameListSortField,
  GameSessionStatus,
  ParticipantRole,
  type GameConfig,
  type ListMyGamesQuery,
} from '@tokenizer/shared/types';
import { orderByOf, type SortColumns } from '@utils/list.utils';
import { z } from 'zod';

const GAME_SORT_COLUMNS: SortColumns<GameListSortField, GameSession> = {
  [GameListSortField.Name]: 'name',
  [GameListSortField.Status]: 'status',
  [GameListSortField.CreatedAt]: 'createdAt',
  [GameListSortField.LastActivityAt]: 'lastActivityAt',
  [GameListSortField.ClosedAt]: 'closedAt',
};

@Injectable()
export class GameSessionsService {
  private readonly logger = new Logger(GameSessionsService.name);

  constructor(
    @InjectRepository(GameSession)
    private readonly gameSessionsRepository: EntityRepository<GameSession>,
  ) {}

  public async create(
    owner: User,
    config: GameConfig,
    name: string,
    maxActive: number = Infinity,
  ): Promise<{ session: GameSession; participants: GameParticipant[] }> {
    if (maxActive === Infinity) return this.insert(owner, config, name);

    let fork: Optional<EntityManager>;
    try {
      return await this.gameSessionsRepository
        .getEntityManager()
        .transactional(async (em) => {
          fork = em;
          await em.execute('select pg_advisory_xact_lock(hashtext(?))', [
            `game-quota:${owner.uuid}`,
          ]);
          const active = await this.countActive(owner.uuid);
          if (active >= maxActive) {
            throw new ForbiddenException(
              `Your plan allows ${maxActive} games at once; finish or abandon one to start another`,
            );
          }
          return this.insert(owner, config, name);
        });
    } finally {
      // The new rows outlive the transaction: see `GameStateService.withRoom`.
      fork?.resetTransactionContext();
    }
  }

  public async countActive(ownerUuid: string): Promise<number> {
    return this.gameSessionsRepository.count({
      owner: ownerUuid,
      status: { $in: [...ACTIVE_GAME_STATUSES] },
    });
  }

  public async listForUser(
    userUuid: string,
    { scope, offset, limit, ...sort }: ListMyGamesQuery,
  ): Promise<{ items: GameSession[]; total: number }> {
    const statuses: GameSessionStatus[] =
      scope === GameListScope.Active
        ? [...ACTIVE_GAME_STATUSES]
        : scope === GameListScope.Ended
          ? [...TERMINAL_GAME_STATUSES]
          : Object.values(GameSessionStatus);

    const [items, total] = await this.gameSessionsRepository.findAndCount(
      {
        status: { $in: statuses },
        $or: [{ owner: userUuid }, { participants: { claimedBy: userUuid } }],
      },
      {
        populate: ['participants', 'participants.avatar', 'owner'],
        orderBy: orderByOf(sort, GAME_SORT_COLUMNS, LIST_GAMES_DEFAULT_SORT),
        offset,
        limit,
      },
    );
    return { items, total };
  }

  private async insert(
    owner: User,
    config: GameConfig,
    name: string,
  ): Promise<{ session: GameSession; participants: GameParticipant[] }> {
    const em = this.gameSessionsRepository.getEntityManager();

    const session = new GameSession();
    session.owner = owner;
    session.config = config;
    session.name = name;
    session.status = GameSessionStatus.Lobby;
    em.persist(session);

    const participants: GameParticipant[] = [];
    config.seating.seats.forEach((seat, seatIndex) => {
      const participant = new GameParticipant();
      participant.session = session;
      participant.seatIndex = seatIndex;
      participant.role =
        seatIndex === 0 ? ParticipantRole.Host : ParticipantRole.Player;
      participant.initialBalance =
        seat.initialBalance ?? config.seating.defaultInitialBalance;
      participant.balance = participant.initialBalance;

      em.persist(participant);
      participants.push(participant);
    });

    await em.flush();
    this.logger.log(
      `Created game session ${session.uuid} with ${participants.length} seats`,
    );

    return { session, participants };
  }

  public async addParticipant(
    session: GameSession,
    seatIndex: number,
    displayName: string,
    initialBalance: number,
  ): Promise<GameParticipant> {
    const em = this.gameSessionsRepository.getEntityManager();

    const participant = new GameParticipant();
    participant.session = session;
    participant.seatIndex = seatIndex;
    participant.role = ParticipantRole.Player;
    participant.displayName = displayName;
    participant.initialBalance = initialBalance;
    participant.balance = initialBalance;

    em.persist(participant);
    await em.flush();

    this.logger.log(`Added seat ${seatIndex} to game session ${session.uuid}`);

    return participant;
  }

  /** With `refresh`, re-reads the row even if the context already holds it. */
  public async getGameSessionByUuid(
    uuid: string,
    { refresh = false }: { refresh?: boolean } = {},
  ): Promise<GameSession> {
    if (!z.uuid().safeParse(uuid).success)
      throw new NotFoundException('Game session not found');

    const session = await this.gameSessionsRepository.findOne(
      { uuid },
      { populate: ['participants.avatar', 'owner', 'runtimeState'], refresh },
    );

    if (!session) throw new NotFoundException('Game session not found');

    return session;
  }

  public async claim(
    participant: GameParticipant,
    holderId: string,
    displayName?: string,
  ): Promise<GameParticipant> {
    participant.claimedBy = holderId;
    participant.claimedAt = new Date();
    if (displayName !== undefined) participant.displayName = displayName;
    await this.gameSessionsRepository.getEntityManager().flush();

    return participant;
  }

  public async updateSeat(
    participant: GameParticipant,
    displayName?: Nullable<string>,
  ): Promise<GameParticipant> {
    if (displayName !== undefined) participant.displayName = displayName;
    await this.gameSessionsRepository.getEntityManager().flush();

    return participant;
  }

  public async setAvatar(
    participant: GameParticipant,
    avatar: Nullable<File>,
  ): Promise<GameParticipant> {
    const previous = participant.avatar
      ? await participant.avatar.load()
      : null;

    participant.avatar = avatar ? ref(avatar) : undefined;
    if (previous && previous.uuid !== avatar?.uuid)
      previous.deletedAt = new Date();
    await this.gameSessionsRepository.getEntityManager().flush();

    return participant;
  }

  public async syncBalances(
    session: GameSession,
    balances: ReadonlyMap<string, number>,
  ): Promise<void> {
    for (const participant of session.participants.getItems()) {
      const balance = balances.get(participant.uuid);
      if (balance !== undefined) participant.balance = balance;
    }
    await this.gameSessionsRepository.getEntityManager().flush();
  }

  public async setStatus(
    session: GameSession,
    status: GameSessionStatus,
  ): Promise<GameSession> {
    session.status = status;
    await this.gameSessionsRepository.getEntityManager().flush();

    return session;
  }

  public async close(
    session: GameSession,
    status: GameSessionStatus = GameSessionStatus.Finished,
  ): Promise<GameSession> {
    session.status = status;
    session.closedAt = new Date();
    await this.gameSessionsRepository.getEntityManager().flush();

    return session;
  }
}
