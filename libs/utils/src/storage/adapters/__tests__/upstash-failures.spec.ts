/**
 * What a command rejects with when Upstash refuses it or answers something else than JSON, over the real
 * `@upstash/redis` client with only `fetch` faked.
 */
import { StorageConnectionError } from '../../errors';
import { createUpstashClient, UpstashStorageAdapter } from '../upstash';

type Client = { get(key: string): Promise<string | null> };

const connection = { url: 'https://store.invalid', token: 'token-1' };
const unreadable = () => new Response('<html>502 Bad Gateway</html>', { status: 502 });
const refused = () => Response.json({ error: 'ERR max daily request limit exceeded' }, { status: 400 });

describe('a failed Upstash command', () => {
  let answer: () => Response;

  beforeEach(() => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () => answer());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function connectedAdapter() {
    answer = () => Response.json([{ result: 0 }]);
    const adapter = new UpstashStorageAdapter(connection);
    await adapter.connect();
    return adapter;
  }

  it('rejects with the reason, for a client and for the adapter', async () => {
    const stores = [await createUpstashClient<Client>(connection), await connectedAdapter()];

    for (const store of stores) {
      answer = refused;
      await expect(store.get('greeting')).rejects.toThrow('ERR max daily request limit exceeded');
      answer = unreadable;
      const failure = await store.get('greeting').catch((error: unknown) => error);
      expect(String(failure)).toBe('UpstashJSONParseError: Unable to parse response body');
    }
  });

  it('gives a failed connection the reason as its cause', async () => {
    answer = unreadable;
    const failure = await new UpstashStorageAdapter(connection).connect().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StorageConnectionError);
    expect(String((failure as StorageConnectionError).cause)).toBe(
      'UpstashJSONParseError: Unable to parse response body',
    );
  });

  it('gives a failure without such a text as it is', async () => {
    const lost = new TypeError('fetch failed');
    const client = await createUpstashClient<Client>(connection);
    jest.useFakeTimers();
    answer = () => {
      throw lost;
    };

    const failure = client.get('greeting').catch((error: unknown) => error);
    await jest.runAllTimersAsync();
    jest.useRealTimers();

    await expect(failure).resolves.toBe(lost);
  });
});
