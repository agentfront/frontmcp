/**
 * A `throttle.storage` with keys the storage factory does not read (`{ provider: 'redis', host }`) starts the server
 * on the storage built from the keys it reads, with one warning naming `future.strictThrottleStorage`; with that flag
 * set, the server refuses to start.
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../scope.instance';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

function config(future?: { strictThrottleStorage: boolean }): FrontMcpConfigInput {
  return {
    info: { name: 'throttle-storage-keys', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    throttle: { enabled: true, storage: { provider: 'redis', host: 'localhost' } },
    ...(future ? { future } : {}),
  } as unknown as FrontMcpConfigInput;
}

describe('throttle.storage keys it does not read', () => {
  const redisUrl = process.env['REDIS_URL'];

  beforeEach(() => {
    delete process.env['REDIS_URL'];
  });

  afterEach(() => {
    if (redisUrl === undefined) delete process.env['REDIS_URL'];
    else process.env['REDIS_URL'] = redisUrl;
    jest.restoreAllMocks();
  });

  // The warning is once per process: this file's module registry is fresh, so the first server here gets it.
  it('starts on memory and warns once, naming future.strictThrottleStorage', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const instance = await FrontMcpInstance.createForGraph({
      ...config(),
      logging: { level: LogLevel.Warn },
    } as FrontMcpConfigInput);
    try {
      const scope = instance.getScopes()[0] as Scope;
      expect(scope.rateLimitManager).toBeDefined();
      const warnings = warn.mock.calls.map((args) => args.map(String).join(' '));
      expect(warnings.filter((line) => line.includes('strictThrottleStorage'))).toHaveLength(1);
    } finally {
      await instance.shutdown();
    }
  });

  it('refuses to start with future.strictThrottleStorage', async () => {
    await expect(FrontMcpInstance.createForGraph(config({ strictThrottleStorage: true }))).rejects.toThrow(
      'throttle.storage has keys it does not read (provider, host)',
    );
  });
});
