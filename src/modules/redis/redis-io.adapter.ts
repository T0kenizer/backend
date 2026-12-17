import type * as Types from '@modules/redis/redis.types';
import { RedisService } from '@modules/redis/services/redis.service';
import type { INestApplicationContext } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Server, ServerOptions } from 'socket.io';

const REQUESTS_TIMEOUT_MS = 2_000;

export class RedisIoAdapter extends IoAdapter {
  private readonly logger = new Logger(RedisIoAdapter.name);
  private adapterConstructor?: ReturnType<typeof createAdapter>;
  private clients: Types.RedisClient[] = [];

  constructor(private readonly app: INestApplicationContext) {
    super(app);
  }

  async connect(): Promise<void> {
    const redis = this.app.get(RedisService);
    const pub = redis.client.duplicate();
    const sub = redis.client.duplicate();
    for (const client of [pub, sub]) {
      client.on('error', (err: Error) => this.logger.error(err));
    }
    await Promise.all([pub.connect(), sub.connect()]);

    this.clients = [pub, sub];
    this.adapterConstructor = createAdapter(pub, sub, {
      requestsTimeout: REQUESTS_TIMEOUT_MS,
    });
  }

  override createIOServer(port: number, options?: ServerOptions): Server {
    const server = super.createIOServer(port, options) as Server;
    if (this.adapterConstructor) server.adapter(this.adapterConstructor);
    return server;
  }

  override async dispose(): Promise<void> {
    await Promise.all(
      this.clients.filter((c) => c.isOpen).map((client) => client.quit()),
    );
    this.clients = [];
  }
}
