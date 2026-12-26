/**
 * The server's log has the connection of a Redis store the plugin opens: with `type: 'redis'`, and with `global-store` on
 * the server's Redis host.
 */
import 'reflect-metadata';

import {
  App,
  FrontMcpInstance,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  type FrontMcpConfigInput,
  type LogRecord,
} from '@frontmcp/sdk';

import CachePlugin from '../cache.plugin';
import type { CachePluginOptions } from '../cache.types';
import { startTcpRedis } from './fixtures/tcp-redis.fixture';

let messages: string[] = [];

@LogTransport({ name: 'RedisConnectionLog', description: 'Keeps what the plugin says of its connection' })
class ConnectionLog extends LogTransportInterface {
  log(record: LogRecord): void {
    if (/^CachePlugin .*Redis/.test(record.message)) messages.push(record.message);
  }
}

async function untilLogged(message: string): Promise<void> {
  for (let tries = 0; tries < 200 && !messages.includes(message); tries++) {
    await new Promise((settle) => setTimeout(settle, 10));
  }
  expect(messages).toContain(message);
}

describe("the log of the plugin's Redis connection", () => {
  let redis: Awaited<ReturnType<typeof startTcpRedis>>;

  beforeEach(async () => {
    messages = [];
    redis = await startTcpRedis();
  });

  afterEach(() => redis.stop());

  const cases: Array<[type: string, options: (port: number) => CachePluginOptions, server: boolean]> = [
    ['redis', (port) => ({ type: 'redis', config: { host: '127.0.0.1', port } }), false],
    ['global-store', () => ({ type: 'global-store' }), true],
  ];
  it.each(cases)("goes to the server's logger with type %p", async (_type, optionsFor, onServer) => {
    @App({ id: 'rates', name: 'Rates', plugins: [CachePlugin.init(optionsFor(redis.port))] })
    class RatesApp {}
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'cache-redis-log', version: '1.0.0' },
      apps: [RatesApp],
      ...(onServer && { redis: { host: '127.0.0.1', port: redis.port } }),
      logging: { level: LogLevel.Info, enableConsole: false, transports: [ConnectionLog] },
    } as FrontMcpConfigInput);

    try {
      await untilLogged('CachePlugin is connected to Redis');
      await redis.stop();
      await untilLogged('CachePlugin has a Redis connection error');
    } finally {
      await server.dispose();
    }
  });
});
