/**
 * The errors of the Upstash and Vercel KV stores say why the store refused, over the real clients with only `fetch`
 * faked.
 */
import type { BaseStorageAdapter } from '../base';
import { UpstashStorageAdapter } from '../upstash';
import { VercelKvStorageAdapter } from '../vercel-kv';

const LIMIT_REACHED = 'ERR max requests limit exceeded. Limit: 500000, Usage: 500000';
const restOptions = { url: 'https://fake-redis.example.com', token: 'token' };

describe.each<[string, () => BaseStorageAdapter, string]>([
  ['UpstashStorageAdapter', () => new UpstashStorageAdapter(restOptions), 'Failed to connect to Upstash Redis'],
  ['VercelKvStorageAdapter', () => new VercelKvStorageAdapter(restOptions), 'Failed to connect to Vercel KV'],
])('the errors of %s', (_adapterName, createAdapter, connectFailed) => {
  let answer: () => Response;

  beforeEach(() => {
    answer = () => Response.json([{ result: 0 }]);
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => answer());
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each<[string, (adapter: BaseStorageAdapter) => Promise<unknown>]>([
    ['get', (adapter) => adapter.get('theme')],
    ['set', (adapter) => adapter.set('theme', 'dark')],
    ['deleteIfEquals', (adapter) => adapter.deleteIfEquals('theme', 'dark')],
  ])('give the reason of the store for %s', async (_command, run) => {
    const adapter = createAdapter();
    await adapter.connect();
    answer = () => Response.json({ error: LIMIT_REACHED }, { status: 400 });

    await expect(run(adapter)).rejects.toMatchObject({ name: 'UpstashError', message: LIMIT_REACHED });
  });

  it('give the reason of one command where others go through', async () => {
    const adapter = createAdapter();
    await adapter.connect();
    answer = () => Response.json([{ result: 1 }, { error: 'WRONGTYPE not a number' }]);

    const [deleted, counted] = await Promise.allSettled([adapter.delete('theme'), adapter.incr('theme')]);

    expect(deleted).toEqual({ status: 'fulfilled', value: true });
    expect((counted as PromiseRejectedResult).reason).toMatchObject({
      name: 'UpstashError',
      message: 'Command failed: WRONGTYPE not a number',
    });
  });

  it('give the reason when the store refuses the first request', async () => {
    answer = () => Response.json({ error: 'WRONGPASS invalid password' }, { status: 401 });

    await expect(createAdapter().connect()).rejects.toMatchObject({
      name: 'StorageConnectionError',
      message: `${connectFailed}: WRONGPASS invalid password`,
    });
  });

  it('say so when the answer is not one of the store', async () => {
    const adapter = createAdapter();
    await adapter.connect();
    answer = () => new Response('<html>Bad gateway</html>', { status: 502 });

    await expect(adapter.get('theme')).rejects.toThrow('Unable to parse response body');
  });

  it('keep an error of the network as it is', async () => {
    const adapter = createAdapter();
    await adapter.connect();
    const failure = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    answer = () => {
      throw failure;
    };

    const reading = adapter.get('theme').catch((error: unknown) => error);
    await jest.runAllTimersAsync();
    jest.useRealTimers();

    await expect(reading).resolves.toBe(failure);
  });
});
