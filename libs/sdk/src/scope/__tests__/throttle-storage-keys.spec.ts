/**
 * A `throttle.storage` with keys the storage factory does not read (`{ provider: 'redis', host }`) stops the server
 * at startup (BC2-016).
 */
import 'reflect-metadata';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

function config(): FrontMcpConfigInput {
  return {
    info: { name: 'throttle-storage-keys', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    throttle: { enabled: true, storage: { provider: 'redis', host: 'localhost' } },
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

  it('refuses to start by default', async () => {
    await expect(FrontMcpInstance.createForGraph(config())).rejects.toThrow(
      'throttle.storage has keys it does not read (provider, host)',
    );
  });
});
