/**
 * Where a server records the client assertions that were used: a `private_key_jwt` client gets one token for each, so
 * all instances have to see the record. A server whose instances would each keep their own says so when it starts.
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

const NOTE = 'are recorded once per instance';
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
  strict?: boolean;
  auth?: object;
  method?: 'private_key_jwt' | 'client_secret_basic';
}

/** Start a server with one machine client; the answer has what it logged about used assertions. */
async function startWith({ mode, strict, auth, method = 'private_key_jwt' }: Setup): Promise<string[]> {
  if (mode) process.env['FRONTMCP_DEPLOYMENT_MODE'] = mode;
  resetRuntimeContext();
  const credential = method === 'private_key_jwt' ? { jwks: { keys: [publicJwk] } } : { clientSecret: 'made-up-value' };
  const lines: string[] = [];
  @LogTransport({ name: 'lines', description: 'Keeps what the tests read' })
  class LinesTransport extends LogTransportInterface {
    log({ message }: { message: string }) {
      if (message.includes(NOTE)) lines.push(message);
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
      future: strict === undefined ? {} : { strictClientAssertionStorage: strict },
      logging: { enableConsole: false, transports: [LinesTransport] },
    } as unknown as FrontMcpConfigInput),
  );
  return lines;
}

describe('used client assertions', () => {
  it.each(['serverless', 'distributed'])('kept in memory by a %s server are named once at its start', async (mode) => {
    const lines = await startWith({ mode });

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`this ${mode} server keeps them in memory`);
    expect(lines[0]).toContain('strictClientAssertionStorage: true');
  });

  it.each(['serverless', 'distributed'])(
    'kept in memory stop the start of a %s server with the option',
    async (mode) => {
      await expect(startWith({ mode, strict: true })).rejects.toThrow('auth.tokenStorage');
    },
  );

  it.each<[string, Setup]>([
    ['a server of one instance', { strict: true }],
    ['a server whose clients have secrets', { mode: 'serverless', strict: true, method: 'client_secret_basic' }],
    ['a server without the grant', { mode: 'serverless', strict: true, auth: { clientCredentials: false } }],
  ])('are no matter for %s', async (_label, setup) => {
    expect(await startWith(setup)).toEqual([]);
  });
});

describe('a token storage that all instances share', () => {
  /** `storage` in place of the Redis a deployment has. */
  const withStorage = (storage: MemoryStorageAdapter | object) => {
    const auth = LocalPrimaryAuth.prototype as unknown as { initializeStores(): Promise<void> };
    jest.spyOn(auth, 'initializeStores').mockImplementation(async function (this: unknown) {
      (this as { storageAdapter: unknown }).storageAdapter = storage;
    });
  };
  const shared = (set: () => Promise<void>) => ({ set, get: async () => null, delete: async () => true });

  it('serves with the option when it writes a value only once', async () => {
    withStorage(shared(async () => undefined));
    expect(await startWith({ mode: 'serverless', strict: true })).toEqual([]);
  });

  it('stops the start with the option when it cannot, and when it cannot be asked', async () => {
    withStorage(
      shared(async () => {
        throw new StorageNotSupportedError('ifNotExists', 'kv');
      }),
    );
    await expect(startWith({ strict: true })).rejects.toThrow('no conditional write');
    withStorage(
      shared(async () => {
        throw new Error('storage is away');
      }),
    );
    await expect(startWith({ strict: true })).rejects.toThrow('storage is away');
  });
});
