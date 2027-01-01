/**
 * Where a server records the client assertions that were used: a `private_key_jwt` client gets one token for each, so
 * all instances have to see the record. A server whose instances would each keep their own does not start, unless
 * `allowPerInstanceReplay` accepts that.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, type JWK } from 'jose';

import { MemoryStorageAdapter, resetRuntimeContext, StorageNotSupportedError } from '@frontmcp/utils';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, LogTransport, LogTransportInterface, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return {};
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

const NOTE = 'Used assertions (jti)';
const OPTION = 'auth.clientAssertions.allowPerInstanceReplay';
const servers: TestFetchServer[] = [];
const savedMode = process.env['FRONTMCP_DEPLOYMENT_MODE'];
let publicJwk: JWK;

beforeAll(async () => {
  publicJwk = { ...(await exportJWK((await generateKeyPair('ES256')).publicKey)), kid: 'one' };
});

afterEach(async () => {
  jest.restoreAllMocks();
  await disposeServers(servers.splice(0));
  if (savedMode === undefined) delete process.env['FRONTMCP_DEPLOYMENT_MODE'];
  else process.env['FRONTMCP_DEPLOYMENT_MODE'] = savedMode;
  resetRuntimeContext();
});

interface Setup {
  mode?: string;
  auth?: object;
  method?: 'private_key_jwt' | 'client_secret_basic';
}

/** Start a server with one machine client; the answer has what it logged about used assertions. */
async function startWith({ mode, auth, method = 'private_key_jwt' }: Setup): Promise<string[]> {
  if (mode) process.env['FRONTMCP_DEPLOYMENT_MODE'] = mode;
  resetRuntimeContext();
  const credential = method === 'private_key_jwt' ? { jwks: { keys: [publicJwk] } } : { clientSecret: 'made-up-value' };
  const lines: string[] = [];
  @LogTransport({ name: 'lines', description: 'Keeps what the tests read' })
  class LinesTransport extends LogTransportInterface {
    log({ message }: { message: string }) {
      if (message.includes(OPTION)) lines.push(message);
    }
  }
  const client = {
    clientId: 'robot',
    tokenEndpointAuthMethod: method,
    grantTypes: ['client_credentials'],
    ...credential,
  };
  servers.push(
    await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      auth: { mode: 'local', clientCredentials: true, dcr: { clients: [client] }, ...auth },
      logging: { enableConsole: false, transports: [LinesTransport] },
    } as unknown as FrontMcpConfigInput),
  );
  return lines;
}

const ACCEPTED = { clientAssertions: { allowPerInstanceReplay: true } };

describe('used client assertions', () => {
  it.each(['serverless', 'distributed'])('kept in memory stop the start of a %s server', async (mode) => {
    const refused = startWith({ mode });
    await expect(refused).rejects.toThrow(`in a ${mode} deployment, once per instance`);
    await expect(refused).rejects.toThrow(OPTION);
  });

  it('kept in memory stop the start in remote mode too', async () => {
    const auth = { mode: 'remote', provider: 'https://idp.example.com', clientId: 'desk-upstream' };
    await expect(startWith({ mode: 'serverless', auth })).rejects.toThrow(NOTE);
  });

  it('may stay in memory with the option, which one line at the start names', async () => {
    const lines = await startWith({ mode: 'serverless', auth: ACCEPTED });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('once per instance');
  });

  it.each<[string, Setup]>([
    ['a server of one instance', {}],
    ['a server whose clients have secrets', { mode: 'serverless', method: 'client_secret_basic' }],
    ['a server without the grant', { mode: 'serverless', auth: { clientCredentials: false } }],
  ])('are no matter for %s', async (_label, setup) => {
    expect(await startWith(setup)).toEqual([]);
  });
});

describe('a token storage that all instances share', () => {
  /** A storage in place of the Redis a deployment has: it writes a value once, unless `faults` stop its first writes. */
  const withStorage = (...faults: Error[]) => {
    const values = new Map<string, string>();
    const storage = {
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: string) => {
        const fault = faults.shift();
        if (fault) throw fault;
        if (!values.has(key)) values.set(key, value);
      },
      delete: async (key: string) => values.delete(key),
    };
    const auth = LocalPrimaryAuth.prototype as unknown as { initializeStores(): Promise<void> };
    jest.spyOn(auth, 'initializeStores').mockImplementation(async function (this: unknown) {
      (this as { storageAdapter: unknown }).storageAdapter = storage;
    });
  };

  it('serves when it writes a value only once', async () => {
    withStorage();
    expect(await startWith({ mode: 'serverless' })).toEqual([]);
  });

  it('stops the start when it cannot, on one instance too, and when it cannot be asked', async () => {
    withStorage(new StorageNotSupportedError('ifNotExists', 'kv'));
    await expect(startWith({})).rejects.toThrow('no conditional write');
    withStorage(new Error('storage is away'));
    await expect(startWith({})).rejects.toThrow('storage is away');
  });

  /** A server whose clients have secrets, so only what people and tools use is recorded. */
  const withSecrets = (auth?: object) => startWith({ method: 'client_secret_basic', auth });
  const authOf = (server: TestFetchServer) => server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;

  it('stops the start without a client that signs too, for what works once besides', async () => {
    withStorage(new StorageNotSupportedError('ifNotExists', 'kv'));
    const refused = withSecrets();
    await expect(refused).rejects.toThrow('no conditional write, so used connect links');
    await expect(refused).rejects.toThrow(OPTION);
  });

  it('serves with the option, and says once at the start that each instance records on its own', async () => {
    withStorage(new StorageNotSupportedError('ifNotExists', 'kv'));
    const lines = await withSecrets(ACCEPTED);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('in its own memory');

    const auth = authOf(servers[0]);
    expect([await auth.claimOnce('link:1', 60_000), await auth.claimOnce('link:1', 60_000)]).toEqual([true, false]);
  });

  it('that does not answer at the start is asked again on use', async () => {
    withStorage(new Error('storage is away'));
    expect(await withSecrets()).toEqual([]);

    const auth = authOf(servers[0]);
    expect([await auth.claimOnce('link:1', 60_000), await auth.claimOnce('link:1', 60_000)]).toEqual([true, false]);
  });

  it('records with setIfAbsent() where set() has no condition', async () => {
    const store = new MemoryStorageAdapter();
    const plainSet = store.set.bind(store);
    jest.spyOn(store, 'set').mockImplementation(async (key, value, options) => {
      if (options?.ifNotExists) throw new StorageNotSupportedError('ifNotExists', 'own');
      return plainSet(key, value, options);
    });
    await withSecrets({ tokenStorage: { adapter: store } });

    const auth = authOf(servers[0]);
    expect([await auth.claimOnce('link:1', 60_000), await auth.claimOnce('link:1', 60_000)]).toEqual([true, false]);
  });
});
