/**
 * The job stores open `jobs.store.redis` with a Redis client, so a Upstash one connected to localhost. A server
 * whose `jobs.store.redis` is Upstash now refuses to start, in server and CLI mode; a top-level Upstash is passed
 * over, and the runs stay in memory.
 */
import 'reflect-metadata';

import { App, LogLevel, type FrontMcpConfigInput } from '../../common';
import { connect } from '../../direct/connect';

const createRedisConnection = jest.fn();

jest.mock('@frontmcp/utils', () => ({
  ...jest.requireActual('@frontmcp/utils'),
  createRedisConnection: (options: unknown) => createRedisConnection(options),
}));

@App({ id: 'empty', name: 'Empty' })
class EmptyApp {}

const configOf = (options: Record<string, unknown>) =>
  ({
    info: { name: 'job-store-upstash', version: '1.0.0' },
    apps: [EmptyApp],
    logging: { level: LogLevel.Off },
    ...options,
  }) as FrontMcpConfigInput;

describe('a server whose jobs would use Upstash', () => {
  beforeEach(() => createRedisConnection.mockReset());

  it.each([
    ['server', undefined],
    ['CLI', 'cli' as const],
  ])('refuses a Upstash jobs.store.redis in %s mode, and connects to no Redis', async (_mode, mode) => {
    const config = configOf({ jobs: { enabled: true, store: { redis: { provider: 'upstash' } } } });

    await expect(connect(config, { mode })).rejects.toThrow(
      expect.objectContaining({ name: 'JobStoreNotSupportedError' }),
    );
    expect(createRedisConnection).not.toHaveBeenCalled();
  });

  it('keeps the runs in memory beside a top-level Upstash', async () => {
    const config = configOf({ redis: { provider: 'upstash' }, jobs: { enabled: true } });

    const client = await connect(config, { mode: 'cli' });
    await client.close();

    expect(createRedisConnection).not.toHaveBeenCalled();
  });
});
