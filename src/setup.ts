import { DatabaseExceptionInterceptor } from '@interceptors/database-exception.interceptor';
import { LoggingInterceptor } from '@interceptors/logging.interceptor';
import { ConfigService } from '@modules/config/config.service';
import { RedisIoAdapter } from '@modules/redis/redis-io.adapter';
import { RedisService } from '@modules/redis/services/redis.service';
import {
  AUTH_COOKIE_NAME,
  SESSION_KEY_PREFIX,
} from '@modules/sessions/sessions.constants';
import {
  sessionActivityMiddleware,
  sessionExpirationMiddleware,
} from '@modules/sessions/sessions.middleware';
import { SessionsService } from '@modules/sessions/sessions.service';
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  INestApplication,
  Logger,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { RedisStore } from 'connect-redis';
import type { Express } from 'express';
import session from 'express-session';
import { ZodSerializationException, ZodValidationPipe } from 'nestjs-zod';
import passport from 'passport';

@Catch(HttpException)
class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);

  constructor(private readonly httpAdapterHost: HttpAdapterHost) {}

  catch(exception: HttpException, host: ArgumentsHost) {
    if (exception instanceof ZodSerializationException) {
      const zodError = exception.getZodError() as { message: string };
      this.logger.error(`ZodSerializationException: ${zodError.message}`);
    }

    const { httpAdapter } = this.httpAdapterHost;
    const ctx = host.switchToHttp();
    httpAdapter.reply(
      ctx.getResponse(),
      exception.getResponse(),
      exception.getStatus(),
    );
  }
}

export function setupApp(app: INestApplication): INestApplication {
  const configService = app.get(ConfigService);
  const redisService = app.get(RedisService);
  const isDev = configService.get('NODE_ENV') === 'development';

  app.useGlobalPipes(new ZodValidationPipe());
  app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost)));
  app.useGlobalInterceptors(
    new LoggingInterceptor(isDev),
    new DatabaseExceptionInterceptor(),
  );

  // TLS is terminated by Cloudflare; internally everything is plain HTTP over
  // cloudflared -> Traefik -> Node (two proxy hops). Trusting them lets
  // express-session read X-Forwarded-Proto: https and emit the `secure` cookie.
  if (configService.get('NODE_ENV') === 'production') {
    const expressApp = app.getHttpAdapter().getInstance() as Express;
    expressApp.set('trust proxy', 2);
  }

  app.enableCors({
    origin:
      configService.get('NODE_ENV') === 'production'
        ? 'https://tokenizer.fr'
        : true,
    credentials: true,
  });

  app.use(
    session({
      name: AUTH_COOKIE_NAME,
      store: new RedisStore({
        client: redisService.client,
        prefix: SESSION_KEY_PREFIX,
      }),
      secret: configService.get('SECRET_KEY'),
      resave: false,
      saveUninitialized: false,
      rolling: true,
      cookie: {
        httpOnly: true,
        secure: configService.get('NODE_ENV') === 'production',
        signed: true,
        // 'lax' (not 'strict') so the session cookie is still sent on the
        // top-level redirect coming back from Google's OAuth screen.
        sameSite: 'lax',
      },
    }),
  );

  app.use(sessionExpirationMiddleware);
  app.use(passport.initialize());
  app.use(passport.session());
  app.use(sessionActivityMiddleware(app.get(SessionsService)));

  return app;
}

export async function setupWebSockets(app: INestApplication): Promise<void> {
  const adapter = new RedisIoAdapter(app);
  await adapter.connect();
  app.useWebSocketAdapter(adapter);
}
