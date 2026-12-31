/**
 * What a command rejects with when Upstash refuses it or answers something else than JSON, over the real
 * `@upstash/redis` client with only `fetch` faked.
 */
import { StorageConnectionError } from '../../errors';
import { createUpstashClient, UpstashStorageAdapter } from '../upstash';

type Client = { get(key: string): Promise<string | null> };

interface Pipeline {
  get(key: string): Pipeline;
  exec(): Promise<unknown[]>;
}

/** What the client makes, each with a request of its own. */
interface ClientParts {
  pipeline(): Pipeline;
  multi(): Pipeline;
  createScript(script: string): { eval(keys: string[], args: string[]): Promise<unknown> };
  json: { get(key: string): Promise<unknown> };
}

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

  it.each<[part: string, send: (client: ClientParts) => Promise<unknown>]>([
    ['pipeline()', (client) => client.pipeline().get('greeting').get('farewell').exec()],
    ['multi()', (client) => client.multi().get('greeting').exec()],
    ['createScript()', (client) => client.createScript('return 1').eval(['greeting'], [])],
    ['json', (client) => client.json.get('greeting')],
  ])('rejects with the reason for a request of %s', async (_part, send) => {
    const client = await createUpstashClient<ClientParts>(connection);

    answer = refused;
    await expect(send(client)).rejects.toThrow('ERR max daily request limit exceeded');
    answer = unreadable;
    const failure = await send(client).catch((error: unknown) => error);
    expect(String(failure)).toBe('UpstashJSONParseError: Unable to parse response body');
  });

  it('answers a pipeline with what its commands give', async () => {
    const client = await createUpstashClient<ClientParts>(connection);
    answer = () => Response.json([{ result: 'hello' }, { result: null }]);

    await expect(client.pipeline().get('greeting').get('farewell').exec()).resolves.toEqual(['hello', null]);
  });

  it('gives a failed connection the reason as its cause', async () => {
    answer = unreadable;
    const failure = await new UpstashStorageAdapter(connection).connect().catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(StorageConnectionError);
    expect(String((failure as StorageConnectionError).cause)).toBe(
      'UpstashJSONParseError: Unable to parse response body',
    );
  });

  it.each([
    ['Failed to parse URL from https://store:port/pipeline', 'Failed to parse URL'],
    ['Headers.append: "Bearer token\nline" is an invalid header value.', 'the token is an invalid header value.'],
  ])('says what is wrong with a setting that fetch refuses: %j', async (text, reason) => {
    const client = await createUpstashClient<Client>(connection);
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    answer = () => {
      throw new TypeError(text);
    };

    const reading = client.get('greeting').catch((error: Error) => error.message);
    await jest.runAllTimersAsync();
    jest.useRealTimers();

    await expect(reading).resolves.toMatch(new RegExp(`${reason}$`));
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
