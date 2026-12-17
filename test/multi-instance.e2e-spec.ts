import { setupApp, setupWebSockets } from '@/setup';
import { GameParticipant } from '@entities/game/game-participant.entity';
import { GameSession } from '@entities/game/game-session.entity';
import { User } from '@entities/user.entity';
import { EntityManager } from '@mikro-orm/postgresql';
import { AppModule } from '@modules/app.module';
import { GameCodesService } from '@modules/game-core/game-codes.service';
import { GameLifecycleService } from '@modules/game-core/game-lifecycle.service';
import { GameRoomsService } from '@modules/game-core/game-rooms.service';
import { AUTH_COOKIE_NAME } from '@modules/sessions/sessions.constants';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  GameClientMessage,
  GameMode,
  GameServerEvent,
  GameSessionStatus,
  HandEventType,
  HandStatus,
  PokerAction,
  type GameSnapshot,
} from '@tokenizer/shared/types';
import bcrypt from 'bcrypt';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import type { App } from 'supertest/types';

interface JoinResponse {
  snapshot: GameSnapshot;
  token: string;
  participantId: string;
}

type PokerSnapshot = Extract<GameSnapshot, { mode: GameMode.Poker }>;

function poker(snapshot: GameSnapshot): PokerSnapshot {
  if (snapshot.mode !== GameMode.Poker) throw new Error('Expected poker');
  return snapshot;
}

async function boot(): Promise<{ app: INestApplication<App>; url: string }> {
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();
  const app = moduleFixture.createNestApplication<INestApplication<App>>();
  setupApp(app);
  await setupWebSockets(app);
  await app.listen(0, '127.0.0.1');
  return { app, url: await app.getUrl() };
}

function connect(url: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(url, { transports: ['websocket'], forceNew: true });
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
}

function emit<T>(socket: Socket, event: string, payload?: unknown): Promise<T> {
  return socket.timeout(5_000).emitWithAck(event, payload) as Promise<T>;
}

function next<T>(socket: Socket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`No ${event} within 5s`)),
      5_000,
    );
    socket.once(event, (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe('Two backend instances (e2e)', () => {
  let a: { app: INestApplication<App>; url: string };
  let b: { app: INestApplication<App>; url: string };
  let em: EntityManager;
  const sockets: Socket[] = [];

  const suffix = Date.now().toString(36);
  const credentials = {
    username: `e2e_multi_${suffix}`,
    email: `e2e_multi_${suffix}@example.com`,
    password: 'Sup3r-Secret!',
  };
  let cookie: string;

  let gameUuid: string;
  let host: JoinResponse;
  let guest: JoinResponse;
  let hostSocket: Socket;
  let guestSocket: Socket;

  beforeAll(async () => {
    [a, b] = await Promise.all([boot(), boot()]);
    em = a.app.get(EntityManager);

    // Written straight to the database: signing up would queue a confirmation
    // mail, and this spec is about tables, not mail delivery.
    const fork = em.fork();
    fork.create(User, {
      username: credentials.username,
      email: credentials.email,
      password: bcrypt.hashSync(credentials.password, 4),
    });
    await fork.flush();
    // Logged in on B, then used on A: the session store is shared too.
    const login = await request(b.app.getHttpServer())
      .post('/sessions')
      .send({ login: credentials.username, password: credentials.password })
      .expect(201);
    cookie = (login.get('Set-Cookie') ?? []).find((c) =>
      c.startsWith(`${AUTH_COOKIE_NAME}=`),
    )!;
  });

  afterAll(async () => {
    sockets.forEach((socket) => socket.disconnect());
    // Leaves the database as it found it, wherever this runs.
    const fork = em.fork();
    if (gameUuid) {
      await a.app.get(GameCodesService).revoke(gameUuid);
      await a.app.get(GameLifecycleService).cancelRoomRelease(gameUuid);
      await a.app.get(GameLifecycleService).cancelRoomTeardown(gameUuid);
      await fork.nativeDelete(GameParticipant, { session: gameUuid });
      await fork.nativeDelete(GameSession, { uuid: gameUuid });
    }
    await fork.nativeDelete(User, { email: credentials.email });
    await Promise.all([a?.app.close(), b?.app.close()]);
  });

  it('creates a table on one instance and seats a guest from the other', async () => {
    const created = await request(a.app.getHttpServer())
      .post('/games')
      .set('Cookie', cookie)
      .send({ name: 'Split table', mode: GameMode.Poker })
      .expect(201);
    host = created.body as JoinResponse;
    gameUuid = host.snapshot.id;

    const joined = await request(b.app.getHttpServer())
      .post(`/games/${gameUuid}/participants`)
      .send({ displayName: 'Guest' })
      .expect(200);
    guest = joined.body as JoinResponse;

    expect(guest.snapshot.joinCode).toBe(host.snapshot.joinCode);
    expect(guest.snapshot.participants.filter((p) => p.claimed)).toHaveLength(
      2,
    );
    await expect(a.app.get(GameCodesService).isHot(gameUuid)).resolves.toBe(
      true,
    );
  });

  it('carries broadcasts and presence across instances', async () => {
    hostSocket = await connect(a.url);
    guestSocket = await connect(b.url);
    sockets.push(hostSocket, guestSocket);

    await emit(hostSocket, GameClientMessage.Attach, {
      gameUuid,
      token: host.token,
    });
    const heard = next<GameSnapshot>(
      hostSocket,
      GameServerEvent.ParticipantJoined,
    );
    await emit(guestSocket, GameClientMessage.Attach, {
      gameUuid,
      token: guest.token,
    });

    // The guest attached on B; the host, on A, hears it — and sees both seats
    // connected, which only a cluster-wide presence can tell.
    const snapshot = await heard;
    const connected = snapshot.participants.filter((p) => p.connected);
    expect(connected.map((p) => p.id).sort()).toEqual(
      [host.participantId, guest.participantId].sort(),
    );
  });

  it('plays a hand with every move on a different instance', async () => {
    const dealt = next<GameSnapshot>(guestSocket, GameServerEvent.HandStarted);
    const started = await emit<{ error?: string }>(
      hostSocket,
      GameClientMessage.StartHand,
    );
    expect(started.error).toBeUndefined();
    let snapshot = poker(await dealt);

    // Two of the four seats are free: the host plays them by proxy, which
    // the engine only allows for a seat nobody is connected to — a rule that
    // reads presence from both instances.
    const seated = (participantId: string) =>
      participantId === host.participantId ||
      participantId === guest.participantId;

    for (let move = 0; move < 40; move++) {
      const hand = snapshot.currentHand!;
      if (hand.status !== HandStatus.Betting) break;
      const actor = hand.betting.activeParticipant!;
      const legal = hand.betting.legalActions;
      const pick =
        legal.find((l) => l.action === PokerAction.Check) ??
        legal.find((l) => l.action === PokerAction.Call)!;

      const sender = actor === guest.participantId ? guestSocket : hostSocket;
      const listener = sender === hostSocket ? guestSocket : hostSocket;
      const applied = next<GameSnapshot>(
        listener,
        GameServerEvent.ActionApplied,
      );
      const ack = await emit<{ error?: string }>(
        sender,
        GameClientMessage.Action,
        {
          action: pick.action,
          targetParticipantId: seated(actor) ? undefined : actor,
        },
      );
      expect(ack.error).toBeUndefined();
      snapshot = poker(await applied);
    }

    expect(snapshot.currentHand!.status).toBe(HandStatus.Showdown);
  });

  it('applies exactly one of two simultaneous moves sent to both instances', async () => {
    // A fresh hand, so somebody is to act.
    const showdown = poker(
      (
        await request(a.app.getHttpServer())
          .get(`/games/${gameUuid}`)
          .expect(200)
      ).body as GameSnapshot,
    );
    await request(b.app.getHttpServer())
      .post(`/games/${gameUuid}/hands/current/showdown`)
      .set('x-player-token', host.token)
      .send({
        awards: showdown.currentHand!.pots.map((pot) => ({
          potId: pot.id,
          winnerParticipantIds: [host.participantId],
        })),
      })
      .expect(200);
    // Dealt over the socket: the REST route's response schema does not match
    // what it returns (a separate, pre-existing bug).
    const started = await emit<{ snapshot: GameSnapshot }>(
      hostSocket,
      GameClientMessage.StartHand,
    );
    const hand = poker(started.snapshot).currentHand!;
    const actor = hand.betting.activeParticipant!;
    const byGuest = actor === guest.participantId;
    const token = byGuest ? guest.token : host.token;
    const target = byGuest || actor === host.participantId ? undefined : actor;

    const call = (app: INestApplication<App>) =>
      request(app.getHttpServer())
        .post(`/games/${gameUuid}/actions`)
        .set('x-player-token', token)
        .send({ action: PokerAction.Fold, targetParticipantId: target });
    const [first, second] = await Promise.all([call(a.app), call(b.app)]);

    // The lock serialises them: one folds, the other finds the hand over.
    expect([first.status, second.status].sort()).toEqual([200, 400]);
    const after = poker(
      (
        await request(b.app.getHttpServer())
          .get(`/games/${gameUuid}`)
          .expect(200)
      ).body as GameSnapshot,
    );
    const folds = after.currentHand!.events.filter(
      (e) => e.type === HandEventType.Fold,
    );
    expect(folds).toHaveLength(1);
  });

  it('lets the other instance cool the table down, and resumes it exactly', async () => {
    // The hand the previous test left in progress, chips in the pot.
    const before = poker(
      (
        await request(b.app.getHttpServer())
          .get(`/games/${gameUuid}`)
          .expect(200)
      ).body as GameSnapshot,
    ).currentHand!;
    expect(before.status).toBe(HandStatus.Betting);

    hostSocket.disconnect();
    guestSocket.disconnect();
    // Wait for both instances to see the sockets go.
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The empty-room job, picked up by B (the table was last touched on A).
    await b.app.get(GameRoomsService).releaseEmptyRoom(gameUuid);
    await expect(a.app.get(GameCodesService).isHot(gameUuid)).resolves.toBe(
      false,
    );
    // Cold is internal: the game is still RUNNING, its state still stored.
    const cold = await em
      .fork()
      .findOneOrFail(
        GameSession,
        { uuid: gameUuid },
        { populate: ['runtimeState'] },
      );
    expect(cold.status).toBe(GameSessionStatus.Running);
    expect(cold.runtimeState?.id).toBe(gameUuid);

    const resumed = poker(
      (
        await request(a.app.getHttpServer())
          .get(`/games/${gameUuid}`)
          .expect(200)
      ).body as GameSnapshot,
    );
    expect(resumed.currentHand!.id).toBe(before.id);
    expect(resumed.currentHand!.pots).toEqual(before.pots);
    expect(resumed.joinCode).not.toBeNull();
    expect(resumed.joinCode).not.toBe(host.snapshot.joinCode);
  });
});
