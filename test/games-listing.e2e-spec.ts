import { setupApp } from '@/setup';
import { File } from '@entities/file.entity';
import { GameParticipant } from '@entities/game/game-participant.entity';
import { GameSession } from '@entities/game/game-session.entity';
import { User } from '@entities/user.entity';
import { ref } from '@mikro-orm/core';
import { EntityManager } from '@mikro-orm/postgresql';
import { AppModule } from '@modules/app.module';
import { GameCodesService } from '@modules/game-core/game-codes.service';
import { GameLifecycleService } from '@modules/game-core/game-lifecycle.service';
import { RedisCacheService } from '@modules/redis/services/redis-cache.service';
import { AUTH_COOKIE_NAME } from '@modules/sessions/sessions.constants';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PLAYER_TOKEN_HEADER } from '@tokenizer/shared/constants/games.constants';
import {
  FileStatus,
  GameListScope,
  GameListSortField,
  GameMode,
  GameSessionStatus,
  SortOrder,
  type CreateGameSessionResponse,
  type ListMyGamesResponse,
} from '@tokenizer/shared/types';
import bcrypt from 'bcrypt';
import request from 'supertest';
import type { App } from 'supertest/types';

describe('Games listing and quota (e2e)', () => {
  let app: INestApplication<App>;
  let em: EntityManager;
  const suffix = Date.now().toString(36);
  const owner = {
    username: `e2e_list_${suffix}`,
    email: `e2e_list_${suffix}@example.com`,
    password: 'Sup3r-Secret!',
  };
  const guest = {
    username: `e2e_list_guest_${suffix}`,
    email: `e2e_list_guest_${suffix}@example.com`,
    password: 'Sup3r-Secret!',
  };
  let ownerCookie: string;
  let guestCookie: string;
  const created: string[] = [];
  /** The owner's player token in each game they created. */
  const tokens = new Map<string, string>();

  const http = () => request(app.getHttpServer());

  async function signIn(credentials: typeof owner): Promise<string> {
    // Written straight to the database: signing up would queue a mail.
    const fork = em.fork();
    fork.create(User, {
      username: credentials.username,
      email: credentials.email,
      password: bcrypt.hashSync(credentials.password, 4),
    });
    await fork.flush();
    const login = await http()
      .post('/sessions')
      .send({ login: credentials.username, password: credentials.password })
      .expect(201);
    return (login.get('Set-Cookie') ?? []).find((c) =>
      c.startsWith(`${AUTH_COOKIE_NAME}=`),
    )!;
  }

  function create(name: string) {
    return http()
      .post('/games')
      .set('Cookie', ownerCookie)
      .send({ name, mode: GameMode.Poker })
      .then((res) => {
        if (res.status === 201) {
          const body = res.body as CreateGameSessionResponse;
          created.push(body.snapshot.id);
          tokens.set(body.snapshot.id, body.token);
        }
        return res;
      });
  }

  async function list(
    cookie: string,
    scope: GameListScope,
    sort: { sort?: string; order?: SortOrder } = {},
  ) {
    const res = await http()
      .get('/games/mine')
      .query({ scope, ...sort })
      .set('Cookie', cookie)
      .expect(200);
    return res.body as ListMyGamesResponse;
  }

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication<INestApplication<App>>();
    setupApp(app);
    await app.init();
    em = app.get(EntityManager);
    ownerCookie = await signIn(owner);
    guestCookie = await signIn(guest);
  });

  afterAll(async () => {
    const codes = app.get(GameCodesService);
    const lifecycle = app.get(GameLifecycleService);
    const fork = em.fork();
    for (const uuid of created) {
      await codes.revoke(uuid);
      await lifecycle.cancelRoomRelease(uuid);
      await lifecycle.cancelRoomTeardown(uuid);
      await fork.nativeDelete(GameParticipant, { session: uuid });
      await fork.nativeDelete(GameSession, { uuid });
    }
    const users = await fork.find(User, {
      email: { $in: [owner.email, guest.email] },
    });
    users.forEach((u) => (u.avatar = undefined));
    await fork.flush();
    await fork.nativeDelete(File, { bucketKey: `e2e/${suffix}.png` });
    await fork.nativeDelete(User, {
      email: { $in: [owner.email, guest.email] },
    });
    await app.close();
  });

  it('refuses the listing to an anonymous visitor', async () => {
    await http().get('/games/mine').expect(401);
  });

  it('takes two creations at once for one place: exactly one wins', async () => {
    await create('First').then((res) => expect(res.status).toBe(201));
    await create('Second').then((res) => expect(res.status).toBe(201));

    // One place left on the free plan, two requests racing for it.
    const statuses = (await Promise.all([create('Third'), create('Fourth')]))
      .map((res) => res.status)
      .sort();
    expect(statuses).toEqual([201, 403]);

    await create('Fifth').then((res) => expect(res.status).toBe(403));
    expect(created).toHaveLength(3);
  });

  it('lists the active games most recently played first, with the quota', async () => {
    const listed = await list(ownerCookie, GameListScope.Active);

    expect(listed.total).toBe(3);
    expect(listed.activeGames).toEqual({ count: 3, max: 3 });
    expect(listed.items.map((item) => item.status)).toEqual([
      GameSessionStatus.Lobby,
      GameSessionStatus.Lobby,
      GameSessionStatus.Lobby,
    ]);
    expect(listed.items.every((item) => item.owned)).toBe(true);
    const times = listed.items.map((item) =>
      new Date(item.lastActivityAt).getTime(),
    );
    expect([...times].sort((x, y) => y - x)).toEqual(times);
  });

  it('sorts the listing on the field and in the direction asked', async () => {
    const names = async (order: SortOrder) =>
      (
        await list(ownerCookie, GameListScope.Active, {
          sort: GameListSortField.Name,
          order,
        })
      ).items.map((item) => item.name);

    const ascending = await names(SortOrder.Asc);
    expect(ascending).toEqual(
      [...ascending].sort((x, y) => x.localeCompare(y)),
    );
    expect(ascending[0]).toBe('First');
    expect(await names(SortOrder.Desc)).toEqual([...ascending].reverse());
  });

  it('refuses a sort field the listing does not offer', async () => {
    await http()
      .get('/games/mine')
      .query({ sort: 'playerCount' })
      .set('Cookie', ownerCookie)
      .expect(400);
  });

  it('lists a game the user only holds a seat in, as not owned', async () => {
    await http()
      .post(`/games/${created[0]}/participants`)
      .set('Cookie', guestCookie)
      .send({ displayName: 'Guest' })
      .expect(200);

    const listed = await list(guestCookie, GameListScope.Active);

    expect(listed.items.map((item) => item.id)).toEqual([created[0]]);
    expect(listed.items[0].owned).toBe(false);
    expect(listed.items[0].playerCount).toBe(2);
    // The seats preview, claimed first in table order: the host's, then the
    // guest's, then the free ones.
    const preview = listed.items[0].players;
    expect(preview.slice(0, 2).map((seat) => seat.claimed)).toEqual([
      true,
      true,
    ]);
    expect(preview[1].displayName).toBe('Guest');
    expect(preview.slice(2).every((seat) => !seat.claimed)).toBe(true);
    // Holding a seat takes none of the guest's own quota.
    expect(listed.activeGames.count).toBe(0);
  });

  it('pages through a sorted listing without skipping or repeating a game', async () => {
    // The guest now holds a seat in one of them: the filter joins the seats.
    const page = async (offset: number) => {
      const res = await http()
        .get('/games/mine')
        .query({
          scope: GameListScope.Active,
          sort: GameListSortField.Name,
          order: SortOrder.Asc,
          offset,
          limit: 2,
        })
        .set('Cookie', ownerCookie)
        .expect(200);
      return res.body as ListMyGamesResponse;
    };

    const first = await page(0);
    const second = await page(2);

    expect(first.total).toBe(3);
    expect(second.total).toBe(3);
    expect(first.items).toHaveLength(2);
    expect(second.items).toHaveLength(1);
    const names = [...first.items, ...second.items].map((item) => item.name);
    expect(new Set(names).size).toBe(3);
    expect(names).toEqual([...names].sort((x, y) => x.localeCompare(y)));
  });

  it('lets only the owner abandon a game, which frees a place', async () => {
    await http()
      .post(`/games/${created[0]}/abandon`)
      .set('Cookie', guestCookie)
      .expect(403);

    const abandoned = await http()
      .post(`/games/${created[0]}/abandon`)
      .set('Cookie', ownerCookie)
      .expect(200);
    expect(abandoned.body).toMatchObject({
      id: created[0],
      status: GameSessionStatus.Abandoned,
    });
    await expect(app.get(GameCodesService).isHot(created[0])).resolves.toBe(
      false,
    );

    const ended = await list(ownerCookie, GameListScope.Ended);
    expect(ended.items.map((item) => item.id)).toEqual([created[0]]);
    expect(ended.items[0].closedAt).not.toBeNull();
    expect((await list(ownerCookie, GameListScope.Active)).total).toBe(2);

    await create('Replacement').then((res) => expect(res.status).toBe(201));
  });

  it('never heats a table to list it', async () => {
    await app.get(GameCodesService).revoke(created[1]);

    await list(ownerCookie, GameListScope.All);

    await expect(app.get(GameCodesService).isHot(created[1])).resolves.toBe(
      false,
    );
  });

  it('answers 409 while another transaction holds the table', async () => {
    await em.fork().transactional(async (tx) => {
      await tx.execute(
        'select 1 from game_sessions where uuid = ? for update',
        [created[1]],
      );
      // Waits out the lock timeout (5s), then gives up cleanly.
      await http().get(`/games/${created[1]}`).expect(409);
    });
  }, 15_000);

  it('shows the table to an owner with an avatar, loaded after the lock', async () => {
    // The owner is read inside the table's transaction; their avatar is a
    // lazy relation only loaded afterwards, while decorating the snapshot.
    const fork = em.fork();
    const user = await fork.findOneOrFail(User, { email: owner.email });
    const file = fork.create(File, {
      bucketKey: `e2e/${suffix}.png`,
      bucketName: 'e2e',
      originalFilename: 'avatar.png',
      mimeType: 'image/png',
      sizeBytes: 1,
      status: FileStatus.Ready,
    });
    user.avatar = ref(file);
    await fork.flush();
    // Seeded so no signing call leaves the test.
    await app
      .get(RedisCacheService)
      .client.set(`signed_url:${file.uuid}`, 'https://storage.test/avatar.png');

    // A place for one more: creating loads the owner before the transaction,
    // which is what bound it to the finished one.
    await http()
      .post(`/games/${created[2]}/abandon`)
      .set('Cookie', ownerCookie)
      .expect(200);
    const res = await create('With avatar');
    expect(res.status).toBe(201);

    const snapshot = (res.body as CreateGameSessionResponse).snapshot;
    expect(snapshot.participants.map((p) => p.avatarUrl)).toContain(
      'https://storage.test/avatar.png',
    );
    await app.get(RedisCacheService).client.del(`signed_url:${file.uuid}`);
  });

  it('notes the activity when the game changes, not when it is read', async () => {
    const uuid = created[created.length - 1];
    const read = () =>
      em
        .fork()
        .findOneOrFail(GameSession, { uuid }, { populate: ['participants'] });
    const hostOf = (session: GameSession) =>
      session.participants.getItems().find((p) => p.seatIndex === 0)!;

    const before = await read();
    await http().get(`/games/${uuid}`).expect(200);
    const afterRead = await read();
    expect(afterRead.lastActivityAt).toEqual(before.lastActivityAt);
    expect(afterRead.updatedAt).toEqual(before.updatedAt);

    await http()
      .patch(`/games/${uuid}/participants/current`)
      .set(PLAYER_TOKEN_HEADER, tokens.get(uuid)!)
      .send({ displayName: 'Renamed host' })
      .expect(200);
    const afterChange = await read();
    expect(afterChange.lastActivityAt.getTime()).toBeGreaterThan(
      before.lastActivityAt.getTime(),
    );
    expect(afterChange.updatedAt.getTime()).toBeGreaterThan(
      before.updatedAt.getTime(),
    );
    expect(hostOf(afterChange).updatedAt.getTime()).toBeGreaterThan(
      hostOf(before).updatedAt.getTime(),
    );
  });
});
