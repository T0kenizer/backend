# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Development
npm run start:dev        # Hot-reload dev server (port 3000, or $PORT)
npm run start:debug      # Dev server with debugger attached
npm run start:prod       # Run the compiled build (dist/main)

# Build & lint
npm run build            # Compile via NestJS CLI
npm run build:migrations # Compile migrations only (tsconfig.migrations.json)
npm run lint             # ESLint check
npm run lint:fix         # ESLint auto-fix
npm run format           # Prettier write

# Testing
npm test                 # Unit tests (*.spec.ts)
npm run test:watch       # Unit tests in watch mode
npm run test:cov         # Unit tests with coverage
npm run test:debug       # Unit tests with debugger attached, --runInBand
npm run test:e2e         # E2E tests (test/jest-e2e.json)

# Database
npm run migrate          # Run pending migrations (mikro-orm migration:up)
npm run migrate:down     # Roll back last migration
npm run makemigrations   # Generate new migration from entity changes

# CLI commands (management scripts)
npm run command -- <command-name>   # e.g. create-superuser

# Shared package
npm run update:shared    # Update @tokenizer/shared from GitHub
```

Commits go through husky + lint-staged (Prettier then ESLint on staged files). Note that lint-staged only matches `*.{js,ts}` and `*.{json,md,yml,yaml}` — `.mjs` files such as `eslint.config.mjs` are **not** formatted on commit, so run Prettier on them by hand.

## Architecture

**Framework stack:** NestJS 11, MikroORM 6 (PostgreSQL), Passport.js (session-based auth), Redis (three instances: sessions, cache, queues), BullMQ (background jobs), Firebase Storage (file uploads, image processing via sharp), Socket.IO (`@nestjs/websockets`), Zod (validation + serialization via nestjs-zod), `@nestjs/jwt` (per-player game tokens — pinned to **v11**, the CJS build; v12 is ESM-only and ts-jest cannot load it), `@nestjs/throttler` (rate limiting).

**Path aliases** (configured in `tsconfig.json`, mirrored in `jest.config.ts`):

- `@modules/*` → `src/modules/*`
- `@entities/*` → `src/entities/*`
- `@decorators/*` → `src/decorators/*`
- `@guards/*` → `src/guards/*`
- `@interceptors/*` → `src/interceptors/*`
- `@commands/*` → `src/modules/commands/*`
- `@utils/*` → `src/utils/*`
- `@/*` → `src/*`
- `@test/*` → `test/*`
- `@factories/*` → `test/factories/*`

**Module structure** (`src/modules/`):

- `config/` — typed `ConfigService` wrapping `@nestjs/config`; all env vars are validated at startup via `config.schema.ts` (Zod schema). Always use `ConfigService.get()` instead of `process.env` inside the app.
- `sessions/` — session CRUD, local + Google OAuth2 (Passport strategies), `AuthenticatedGuard` for protected routes. See the Sessions conventions below.
- `users/` — user CRUD, password hashing (bcrypt), username uniqueness via slugify, Google account linking, avatar (relation to `File`). Usernames are set at creation and **not** editable through `update()`.
- `account-confirmations/` — email confirmation flow: single-use token mailed on signup, sets `User.confirmedAt`.
- `account-deletions/` — account deletion flow: single-use token mailed to confirm the (soft) deletion.
- `password-resets/` — token-based password reset flow with email delivery.
- `mail/` — `@nestjs-modules/mailer` with Handlebars templates in `templates/`. Mails are **queued** (BullMQ `MAIL_QUEUE`) and sent by `MailConsumer`. See the Mail conventions below.
- `files/` — file uploads to Firebase Storage: the `File` row is persisted as `Pending` before the transfer (crash-safe), images are processed with sharp, upload runs sync or async (`FILES_QUEUE` + `FilesConsumer`).
- `firebase/` — `FirebaseService` wrapping firebase-admin (Storage bucket access).
- `stripe/` — `StripeService` wrapping the Stripe SDK client, and `isStripeEnabled`, the condition every Stripe module is registered under.
- `subscriptions/` — Stripe billing: Checkout, customer portal and webhook. Only registered when Stripe is enabled. See the Subscriptions conventions below.
- `plans/` — what each plan grants (`PLAN_METADATA` in `plans.constants.ts`, read **only** through `PlanAccess` in `plans.access.ts` — `PlanAccess.for(user)` / `PlanAccess.of(plan)` then `grants(...features)`, `allowsMode`, `allowsSeats`, `maxSeats`, `maxActiveGames`, `features`; `FeatureGuard`, `GameRoomsService`, the offers catalog and `GET /plans` all go through it, never through `PLAN_METADATA` directly) and the public `GET /plans`, which serves the features of every plan, `Anonymous` and `Free` included. It also holds `PLAN_TIERS`, the rank used to pick the best of several subscriptions.
- `offers/` — what is sold: the catalog (`PRODUCTS` and `CATALOG` in `offers.catalog.ts`, read by `subscriptions/` and the `stripe-sync` command), `planOf(offer)` in `offers.utils.ts`, and the public `GET /offers`, which lists every offer of the catalog with the plan it grants and its displayed price. `Free` is a plan but no offer, so the pricing page joins `GET /offers` to `GET /plans` on `plan`. The English `description` / `marketingFeatures` of `PRODUCTS` are for Stripe only and never reach the frontend, which words the pricing page itself.

  The plan and offer config lives in the backend and **not in `@tokenizer/shared`**, which only keeps the `Plan`/`Feature`/`Offer`/`BillingInterval` enums, `USER_PLANS` and the response schemas.

- `redis/` — three clients exposed as injectable services in `services/`: `RedisService` (core: session storage, the Socket.IO adapter's pub/sub, rate limiting), `RedisQueueService` (BullMQ connection — always pass its `bullConnection` adapter, never the raw client — and the game join codes, since it is the durable one: AOF, `noeviction`), `RedisCacheService`. Each has its own host/port env vars. Also `RedisIoAdapter` (Socket.IO Redis adapter) and `RedisThrottlerStorage` (the throttler's counters, shared by every instance).
- `game-core/` — game runtime exposed over REST (`GameRuntimeController`) and WebSocket (`GameRuntimeGateway`, Socket.IO events `game:*`, payloads validated with the shared Zod schemas). It runs on **any number of instances**: no game state stays in a process between two requests. Each support has one role:
  - **PostgreSQL holds the game** (`GameSessionsService`, `GameStateService`): status, seats, balances, claims, activity, and the game itself in `game_sessions.runtime_state` (jsonb: hand in progress, bets, pots, turn). Every operation on a table goes through `GameStateService.withRoom(uuid, fn)`: one transaction that sets `lock_timeout`, locks the bare session row (`SELECT … FOR UPDATE`, no joins: Postgres refuses it on the nullable side of an outer join), **then** re-reads the session (`refresh: true`, fresh identity map) and loads its game into `GameRuntimeService`, runs `fn`, and writes the game back with the rows. It is also the **only** place `lastActivityAt` moves: when `fn` changed the game (every change to a table goes through it: balances, seats and their names, status, new seats); reads, presence, the code's temperature and a game merely rebuilt from its rows do not count, and neither does an avatar, which lives on the row only. Never set `lastActivityAt` by hand. Two moves on the same table, on any instance, run one after the other; a lock wait that runs out is a 409. `withRoom` is re-entrant (`AsyncLocalStorage`). `GameRuntimeService` and the `runtime/` aggregate are only the working set of one operation: every domain class serializes with `toState()` / `fromState()` (`runtime/runtime.state.ts`); a state stored in another `RUNTIME_STATE_FORMAT` is rebuilt from the rows. A finished game keeps its final state.
  - **The status follows the game's progress only**: `LOBBY` until the first deal, `RUNNING`, then `FINISHED` (closed by the host, or one stack left) or `ABANDONED` (`POST /games/:uuid/abandon`, owner only, from outside the table). The plan's `maxActiveGames` counts owned games in `LOBBY` or `RUNNING`: `GameSessionsService.create` checks it in a transaction under `pg_advisory_xact_lock` per owner, so two creations at once cannot both take the last place. `GET /games/mine` lists the games the user owns or holds a seat in (`scope` ACTIVE / ENDED / ALL) with that quota, sortable on the session columns of `LIST_GAMES_SORT_FIELDS` (most recently played first by default, `LIST_GAMES_DEFAULT_SORT`); it reads rows only and never heats a table. `test/games-listing.e2e-spec.ts` covers both against the real database.
  - **Redis carries the join codes, and with them the temperature of a table** (`GameCodesService`, durable `RedisQueueService`): `game_code:{code}` ↔ `game_uuid:{uuid}`, plus the `games:hot` sorted set (scored by last use) the sweep walks. A table is _hot_ while its code is stored. The temperature is internal: it only lets the 6-digit range roll over, and never touches the game or its status. Any use of a table heats it (`heatUp`: slide the code, or mint one and start the empty-room clock); it cools down (code revoked) once nobody has been connected for 5 minutes; the 30-minute TTL is the safety net. Codes are minted with `SET NX EX` and re-drawn on collision. There is no `join_code` column: a cold game is resumed by uuid and gets a fresh code.
  - **Presence and broadcasts are cluster-wide** (`GamePresenceService`): the Socket.IO Redis adapter (`RedisIoAdapter`, `setupWebSockets()` in `setup.ts`) relays room broadcasts between instances, and presence reads `fetchSockets()` across all of them. Read it **outside** the table's lock (it can take up to the adapter's 2s timeout).
  - **Deferred decisions run on BullMQ** (`GameLifecycleService` + `GameLifecycleConsumer`, `GAME_LIFECYCLE_QUEUE`), never `setTimeout`. Two graces (15s per player, 5min per empty room, job ids derived from the uuid so a reconnection cancels by name), plus a 10-minute sweep over `games:hot` as the backstop. Every job **re-reads presence before acting**.
  - **In-game identity is a signed player token** (`GameTokensService`), issued on join and carrying `{gameUuid, participantId}`. Snapshots expose `claimed`/`connected` and never the holder. REST reads it from the `x-player-token` header; the socket replays it once via `game:attach` and authorises everything else from what the socket was bound to.
  - `GameRoomsService` orchestrates all of the above: runtime work inside `withRoom`, then the slow snapshot decoration (accounts, avatars, presence) and the broadcasts after the lock is released. Socket rooms are keyed **exclusively by session uuid**, never by the code.
  - `test/multi-instance.e2e-spec.ts` boots two app instances on the same Postgres and Redis and plays a table across them (cross-instance join, broadcasts, presence, simultaneous moves, cool-down and exact resume). It is the only proof of the row locking: unit tests fake the transaction (`test/fakes/fake-transactional-em.ts`).

- `commands/` — `nest-commander` CLI commands (`create-superuser`, `create-e2e-user`, `stripe-sync`). Entry point is `src/cli.ts`. `create-e2e-user` gets or creates an `e2e-*` account with the known password `E2E_PASSWORD`, for the e2e skills of the infra repo; it refuses to run in production. `stripe-sync` lives in `StripeCommandsModule`, registered only when Stripe is enabled.
- `health.controller.ts` — `GET /health` (liveness) and `GET /health/ready` (readiness: pings Postgres and the three Redis clients with a 1s timeout).

**Cross-cutting** (outside `src/modules/`):

- `src/main.ts` — bootstrap: `setupApp()`, `setupWebSockets()` (connects the Socket.IO Redis adapter) then `setupSwagger()`, listening on `process.env.PORT` (default `3000`). `PORT` is read straight from the environment, not through `ConfigService`, because it is needed before the app is up.
- `src/setup.ts` — everything global: `ZodValidationPipe`, the `HttpExceptionFilter` (logs `ZodSerializationException`), the interceptors, CORS (`https://tokenizer.fr` in production, reflect-origin otherwise, always `credentials: true`), `express-session`, and `passport.initialize()/session()`. In production it also sets `trust proxy` to `2` — TLS is terminated by Cloudflare and traffic reaches Node over two plain-HTTP hops (cloudflared → Traefik → Node), so express-session needs to trust `X-Forwarded-Proto` to emit the `secure` cookie.
- `src/swagger.ts` — Swagger UI at `GET /docs`, **development only** (it returns early on any other `NODE_ENV`).
- `src/guards/access.guard.ts` — `AccessGuard` ORs the access decorators from `src/decorators/access.decorators.ts`: `@Roles(...roles)` and `@AllowSelf(param)` (route param holding the target user uuid). An undecorated route is **denied by default**.
- `src/interceptors/` — `LoggingInterceptor` (request logging, see the Logging conventions below) and `DatabaseExceptionInterceptor` (maps DB errors, e.g. unique violations → 409). Both are registered globally in `setup.ts`, and the **order matters**: `DatabaseExceptionInterceptor` is registered last so its mapping runs first, letting `LoggingInterceptor` log the mapped 409 instead of a raw 500.
- `src/exceptions/field.exceptions.ts` — field-level exception helpers.
- `src/utils/list.utils.ts` — `orderByOf(query, columns, fallback)`, the generic sort of a list endpoint. Its query schema comes from `listQuerySchema(sortFields, …)` in shared (`sort` among the fields, `order`); `columns` maps each field to an entity column (`SortColumns`, exhaustive over the fields), `fallback` is the list's default order, published as a shared constant so the frontend shows the same one. Without `sort`, the default applies and `order` is ignored; empty values go last; the primary key breaks ties, since offset pagination needs a total order. Sort on the entity's own columns only: a to-many join breaks `findAndCount`.
- `src/types/global.d.ts` — global utility types (see TypeScript conventions below). `src/types/express.d.ts` augments the express `SessionData`.

**Entities** (`src/entities/`):

- `User` — soft-delete via `deletedAt` (filter `notDeleted` applied by default), local + Google OAuth credentials, `role` (`UserRole` enum from shared), `avatar` (→ `File`), `confirmedAt` for email confirmation.
- `File` — Firebase Storage object metadata (unique bucket name/key pair, sha256 checksum, `FileStatus`), soft-delete via `notDeleted` filter.
- `tokens/` — abstract `Token` base class (single-use, expiring, stores `tokenHash`) with concrete `PasswordResetToken`, `AccountConfirmationToken` and `AccountDeletionToken`, each owning its table and `user` FK.
- `game/` — `GameSession` (owner `User`, `GameConfig` stored as plain JSONB, validated with the shared `gameConfigSchema` at the boundaries) and `GameParticipant` (one row per declared seat: `seat_index`, `role` HOST/PLAYER, balances, nullable `user` link, `claimed_by`/`claimed_at`). Both carry an `updatedAt` (`onUpdate`, like `User` and `File`): the row's last write, technical; `GameSession.lastActivityAt` is the business date ("last played") the listing sorts on.

**DTOs** use `nestjs-zod` (`createZodDto`) and pull their schemas from the `@tokenizer/shared` package (GitHub: `T0kenizer/shared`). Validation is applied globally via `ZodValidationPipe`; serialization via `ZodSerializerInterceptor`.

**Background jobs:** BullMQ is wired in `AppModule` via `BullModule.forRootAsync` using `RedisQueueService.bullConnection` (a node-redis adapter — required so BullMQ doesn't fall back to requiring ioredis). Queues: `MAIL_QUEUE` (`MailConsumer`), `FILES_QUEUE` (`FilesConsumer`) and `GAME_LIFECYCLE_QUEUE` (`GameLifecycleConsumer`). Consumers extend `WorkerHost`; DB-touching consumers use `@CreateRequestContext()`. Repeatable jobs go through `queue.upsertJobScheduler(<fixed id>, …)`, not `add(…, { repeat })`, so a restart loop converges on one schedule instead of stacking them.

**Rate limiting:** `ThrottlerModule` is registered globally in `AppModule` with a permissive ceiling (120/min), its counters in Redis (`RedisThrottlerStorage`) so a limit holds across instances instead of being multiplied by their number; routes that need a real limit set their own with `@Throttle`. The two join-code routes are the ones that matter: a 6-digit code is a 10^6 space, so an unthrottled lookup is an enumeration oracle. They also return an identical 404 for an unknown code and an expired one — distinguishing them would confirm which codes were ever issued.

**Shared package:** `@tokenizer/shared` is installed from a **GitHub branch**, pinned in `package.json` (`github:T0kenizer/shared#<branch>`). Constants (field lengths, banned usernames), enums (`UserRole`, `FileStatus`, …) and the Zod schemas behind the DTOs live there. Changing a contract means changing shared first, then `npm run update:shared` here. When a feature branch needs a matching shared branch, repin `package.json` — and when merging two such branches, the pin is a conflict git cannot see: pick the shared branch that contains **both** sides.

## Docker

Orchestration lives at the **monorepo root** (`../`), not in this package: `docker-compose.base.yml` (shared service definitions + network topology) is extended by `docker-compose.dev.yml`, `docker-compose.test.yml` and `docker-compose.yml` (prod). Use the `./compose` wrapper script instead of calling `docker compose` directly — it selects the right compose file and env file (`.env.development` / `.env.test` / `.env.production`, which must exist), and injects `UID`/`GID` and `DOCKER_SOCK`:

```bash
../compose dev up -d --build    # Full dev stack
../compose dev logs -f backend  # Any docker compose args work
../compose test up              # Test environment
../compose prod up -d           # Production
```

**Backend images** (`docker/`):

- `Dockerfile` — multi-stage production build: `builder` (compiles app + migrations) → `migrator` (runs `mikro-orm migration:up`, used as a one-shot container) → `runner` (non-root user, `npm run start:prod`).
- `Dockerfile.dev` — dev image; `src/` and `migrations/` are bind-mounted for hot reload, and the container runs `npm run migrate && npm run start:dev` on startup.

Both images set `ENV PORT=3000` and `EXPOSE ${PORT}`, so the exposed port follows the app's port from a single place.

**Dev stack ports** (bound to `127.0.0.1` only): backend `3000`, frontend `8080`, Storybook `6006`, Postgres `5432`, Redis core/queue/cache `6379`/`6380`/`6381`, Mailpit SMTP `1025` + web UI `8025` (catches all outgoing mail in dev).

**Network topology** (defined in the base file): `edge` (backend + frontend, reachable from the host/reverse proxy) and `internal` (`internal: true` — Postgres and the three Redis instances, unreachable from outside). The backend healthcheck hits `GET /health`; dependent services wait on `service_healthy`.

## Environment Variables

Every var below except `PORT` is declared in `src/modules/config/config.schema.ts` and validated at startup — the app **throws and refuses to boot** if a required one is missing or malformed.

| Variable                                                      | Description                                                                      |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `NODE_ENV`                                                    | `development` (default) \| `production` \| `test` — gates CORS, cookies, Swagger |
| `PORT`                                                        | Optional, read from the raw environment in `main.ts`; defaults to `3000`         |
| `POSTGRES_HOST/PORT/USER/PASSWORD/DB`                         | PostgreSQL connection (`PORT` defaults to `5432`)                                |
| `REDIS_HOST/PORT`                                             | Redis (core, session store)                                                      |
| `REDIS_QUEUE_HOST/PORT`                                       | Redis (BullMQ queues)                                                            |
| `REDIS_CACHE_HOST/PORT`                                       | Redis (cache)                                                                    |
| `SMTP_HOST/FROM_DOMAIN/USER/PASSWORD`                         | All **optional** — mailing is off unless host and domain are both set            |
| `SMTP_PORT`                                                   | Defaults to `1025` (Mailpit in dev)                                              |
| `SECRET_KEY`                                                  | Session secret                                                                   |
| `FIREBASE_PROJECT_ID/CLIENT_EMAIL/PRIVATE_KEY/STORAGE_BUCKET` | Firebase Storage (`\n` in the key is unescaped automatically)                    |
| `GOOGLE_CLIENT_ID/SECRET/CALLBACK_URL`                        | Google OAuth2                                                                    |
| `STRIPE_ENABLED`                                              | `true` \| `false` (default) — billing is off, and the settings below optional    |
| `STRIPE_SECRET_KEY/WEBHOOK_SECRET/CALLBACK_URL`               | Stripe billing (API key, webhook signing secret, browser return URL)             |
| `FRONTEND_URL`                                                | Used for post-OAuth and post-Stripe redirects                                    |

## Database / Migrations

Entities live in `src/entities/**/*.ts`; MikroORM scans them automatically via `autoLoadEntities: true` in `AppModule`. The standalone `mikro-orm.config.ts` (used by the CLI) reads from `process.env` directly.

After modifying an entity, run `npm run makemigrations` to generate a migration, then `npm run migrate` to apply it.

## TypeScript conventions

- File names must be in **kebab-case** (e.g. `game-runtime.service.ts` ✅ — `gameRuntimeService.ts` ❌).
- Use the global utility types `Optional<T>`, `Nullable<T>` and `Nullish<T>`, declared in `src/types/global.d.ts`, instead of writing `T | undefined`, `T | null` or `T | null | undefined` inline.
  - `foo: Optional<string>` ✅ — `foo: string | undefined` ❌
  - `bar: Nullable<Date>` ✅ — `bar: Date | null` ❌
  - `baz: Nullish<number>` ✅ — `baz: number | null | undefined` ❌

## Testing conventions

- **Unit tests** live in `*.spec.ts` files co-located with the file they test (e.g. `users.service.ts` → `users.service.spec.ts` in the same directory). **E2E tests** live in `test/` (`npm run test:e2e`, config in `test/jest-e2e.json`).
- `jest.setup.ts` is wired through `setupFilesAfterEnv`: it silences every `Logger` level and clears mock history before each test. Keep the two in sync — a `jest.setup.ts` that is not referenced from `jest.config.ts` fails silently, tests still green.
- `unbound-method` is disabled for spec files in `eslint.config.mjs`: passing `Logger.prototype.error` to an assertion is the point.
- The Jest config maps `@factories/*` to `test/factories/` and excludes modules/constants/entities/types from coverage. The `package.json` mapping is **anchored** (`^package\.json$`): unanchored, it also caught dependencies resolving their own `../package.json` — sharp reads `config.libvips` from it and throws at import time, so any spec that transitively loaded sharp failed to run.
- After changing `paths` in `tsconfig.json`, mirror them in `jest.config.ts` **and** `test/jest-e2e.json`.
- Run a single spec file: `npx jest src/modules/users/users.service.spec.ts`.

## Sessions

- Sessions are stored in Redis with `connect-redis` (prefix `sess:`), under the cookie `AUTH_COOKIE_NAME` (`GATEAU_SEC`). The cookie is `httpOnly` and `signed`; `secure` is production-only; `sameSite` is `'lax'` — **not** `'strict'`, so the cookie still rides the top-level redirect back from Google's OAuth screen.
- `express-session` runs with `rolling: true`, which on its own would extend _every_ session on _every_ request. `SessionsService.create()` opts each session into one of two regimes, driven by the `stayConnected` flag on the login DTO:
  - `stayConnected: true` → `session.rolling = true`, no absolute deadline: the session truly rolls, up to `EXTENDED_SESSION_TIMEOUT_MS` (30 days) of inactivity.
  - `stayConnected: false` (default) → `session.absoluteExpiresAt` is stamped at `now + SESSION_TIMEOUT_MS` (1 day), and `sessionExpirationMiddleware` (registered in `setup.ts`, right after `session()`) rewrites `cookie.maxAge` to the remaining time on every request. That is what stops `rolling` from renewing a session that was never meant to persist.
- `GET /users/:uuid/sessions` (self or admin, `UserSessionsController`) lists a user's live sessions. express-session cannot look sessions up by user, so `SessionsService.track()` keeps a Redis set `user-sessions:{uuid}` of session ids, and stamps the session with its user agent, IP and Cloudflare location (`CF-IPCountry`, plus `CF-IPCity`/`CF-Region` when the "Add visitor location headers" managed transform is on). It runs on login and then from `sessionActivityMiddleware` (after `passport.session()`), throttled to once per `SESSION_ACTIVITY_INTERVAL_MS`. Expired ids are pruned lazily by `list()`. The listing exposes a sha256 of each session id, never the raw id. `POST /sessions` and `GET /sessions/current` return the same description of the current session, plus its `user`.
- The flag is named `stayConnected` everywhere — DTO, service, `SessionData`. It used to be `rememberMe`; the name lives in `@tokenizer/shared`, so renaming it again means changing shared first.

## Subscriptions

- **Stripe is off unless `STRIPE_ENABLED=true`.** Off, the `STRIPE_*` settings are optional, and `SubscriptionsModule` and `StripeCommandsModule` are not registered at all (`ConditionalModule.registerWhen(…, isStripeEnabled)`): no route under `/subscriptions`, no `stripe-sync`, no `StripeService`. On, the config requires all three settings. Never pass `ConditionalModule` the variable name instead of `isStripeEnabled`: its string condition reads an unset or empty variable, which is how compose passes an unset one, as enabled. The root `STRIPE_ENABLED` also hides the billing pages of the frontend (`NEXT_PUBLIC_STRIPE_ENABLED`, baked in at build).
- **A plan is what a user holds, an offer is how it is sold.** `Plan` is stored on `User` and read by the guards. `Offer` lives in `@tokenizer/shared` (the frontend sends it as `?offer=`) and is never stored. A plan can be sold through several offers (monthly, yearly…) sharing one Stripe product; `planOf(offer)` gives the plan.
- `GET /subscriptions/stripe` redirects to Checkout (no subscription yet) or to the customer portal. Stripe sends the browser back to `GET /subscriptions/stripe/callback`, which redirects to the frontend `/callback/stripe`. `POST /subscriptions/stripe/webhook` covers changes made without a browser (signature checked against the raw body, hence `rawBody: true` in `main.ts`).
- Callback and webhook both go through `syncPlan`, which **re-reads Stripe** instead of trusting URL params or event payloads. When a customer holds several subscriptions, `entitlementsOf` picks the best one: a paying one first, then the highest plan by `PLAN_TIERS`.
- **No Stripe id in the code or the environment.** A price is addressed by its `lookup_key`, resolved at Checkout. `npm run command -- stripe-sync` (idempotent, `--dry-run`, refuses a live key without `--live`) creates `PRODUCTS` and `CATALOG` in the account behind `STRIPE_SECRET_KEY` and mirrors their metadata, descriptions and images (product images are skipped while `FRONTEND_URL` is local, since Stripe could not fetch them).
- Stripe prices are immutable: changing an amount makes the sync create a new price that takes over the lookup key and archive the old one — existing subscribers stay on the old price. That is why `syncPlan` maps a subscription to its offer through **`price.metadata.offer`**, never through the lookup key.
- `Offer.FounderLifetime` is a one-time fee (`founder_lifetime`) plus a 0-priced yearly subscription (`founder_subscription`), so it behaves like any `active` subscription — cancelling it drops the founder to Free at the end of the period. To close the offer, **archive its one-time price in Stripe** and remove the frontend link; the sync never unarchives it.

## Mail

- `MailService` splits every mail in two: `sendX()` only enqueues a job, `deliverX()` is what the consumer calls to talk to SMTP. Never call `deliverX()` from application code — it would block the request on SMTP and lose the retry.
- Only the **domain** is configuration (`SMTP_FROM_DOMAIN`); the mailboxes are the `Sender` enum in `mail.types.ts`, composed by `sender()`, which is typed against it so a mail cannot invent an address in passing. Adding one is a single enum member — never an env var for a full sender address. `DEFAULT_SENDER` (`Sender.Noreply`) is the transport's `from` default.
- Mailing is an **optional feature**: `SMTP_HOST` and `SMTP_FROM_DOMAIN` are optional in the config schema, the mailer falls back to `jsonTransport` when either is missing, and `MailService.enqueue` drops the job when `isMailConfigured()` is false. An instance with no SMTP settings keeps serving requests — but the account confirmation and password reset flows go nowhere, which is why `onModuleInit` says so at `warn` on every boot.
- Templates are Handlebars files under `src/modules/mail/templates`, wrapped by `partials/base.hbs`. They mirror the frontend design tokens (`globals.css`) transcribed to hex, since mail clients understand neither `oklch()` nor CSS variables: paper `#FCFAF6`, card `#FFFFFF`/`#E7E4DF`, ink `#12161F`/`#5B5D63`, coral `#FC425D` with the raised button's lip `#BA0035`. They are light-themed only, on purpose: the clients that would honor a `prefers-color-scheme` block (Apple Mail, Outlook for Mac) are a minority, while Gmail ignores it and darkens on its own terms, so the second palette bought an unpredictable rendering and a duplicated logo. The header is the wordmark as a single `<img>` served from the frontend's `public/logo/` — a PNG, because most clients refuse to render an SVG `<img>`. They reach `dist` through the `assets` entry of `nest-cli.json` — a new template needs no config change, but a new template _directory_ does.
- `MailService.context()` builds the chrome every template needs (`title`, `year`, `appUrl`, `logoUrl`). Handlebars is compiled with `strict: true`, so a key missing from a mail's context throws at render time instead of silently rendering an empty logo.
- `MailConsumer` drops jobs whose token has already expired.

## Logging

- `LoggingInterceptor` logs a 4xx at `warn` and a 5xx at `error`: a client sending a bad request is not a server failure, and burying real failures under 401s and 404s makes the error level useless. Only a 5xx also logs the error object.
- In development (the `debug` flag it is constructed with in `setup.ts`) a 5xx is re-thrown with `error.stack` in the response body. Production returns the bare status.
