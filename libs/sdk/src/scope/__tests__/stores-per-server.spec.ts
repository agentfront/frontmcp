/** `future.storesPerServer`: what a server keeps in a store names it by its `info.name`. */
import 'reflect-metadata';

import { AUTH_PROVIDERS_VAULT } from '@frontmcp/auth';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import type { LocalPrimaryAuth } from '../../auth/instances/instance.local-primary-auth';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { serverKeyPart } from '../../common/utils/server-keys.utils';
import { createElicitationStore } from '../../elicitation/store/elicitation-store.factory';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type { Scope } from '../scope.instance';
import { sharedStoreWarning, warnIfStoreIsShared } from '../shared-store.notice';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

type OwnStores = Pick<
  LocalPrimaryAuth,
  'consentStore' | 'clientApprovalStore' | 'credentialVault' | 'secureStoreBackend'
>;

jest.mock('../../elicitation/store/elicitation-store.factory', () => {
  const actual = jest.requireActual('../../elicitation/store/elicitation-store.factory');
  return { ...actual, createElicitationStore: jest.fn(() => actual.createElicitationStore({ isEdgeRuntime: false })) };
});

const DESK = serverKeyPart('desk');
const RECORD = { userSub: 'nour', clientId: 'app', destination: 'loopback', selectedToolIds: [], seenToolIds: [] };
const servers: Array<{ instance: FrontMcpInstance }> = [];
const savedSecret = process.env['JWT_SECRET'];
let adapter: MemoryStorageAdapter;

beforeAll(() => {
  process.env['JWT_SECRET'] = 'stores-per-server-spec-secret-32-chars';
});

beforeEach(async () => {
  adapter = new MemoryStorageAdapter({ enableSweeper: false });
  await adapter.connect();
});

afterEach(async () => {
  await disposeServers(servers.splice(0));
  await adapter.disconnect();
});

afterAll(() => {
  if (savedSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = savedSecret;
});

async function scopeOf(name: string, storesPerServer: boolean | undefined, extra: object = {}): Promise<Scope> {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name, version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    auth: { mode: 'local', tokenStorage: { adapter } },
    future: { storesPerServer },
    ...extra,
  } as unknown as FrontMcpConfigInput);
  servers.push({ instance });
  const [scope] = instance.getScopes() as Scope[];
  await scope.auth.ready;
  return scope;
}

async function storesOf(name: string, storesPerServer = true, extra: object = {}): Promise<OwnStores> {
  return (await scopeOf(name, storesPerServer, extra)).auth as unknown as OwnStores;
}

describe('the sign-in stores of two servers', () => {
  it.each(['consentStore', 'clientApprovalStore'] as const)('keep the %s of each', async (store) => {
    const [desk, support, deskAgain] = [await storesOf('desk'), await storesOf('support'), await storesOf('desk')];
    await desk[store].set({ ...RECORD, updatedAt: Date.now() });

    expect(await support[store].get('nour', 'app', 'loopback')).toBeNull();
    expect(await deskAgain[store].get('nour', 'app', 'loopback')).toMatchObject(RECORD);
  });

  it('are shared without the option, as before', async () => {
    const [desk, support] = [await storesOf('desk', false), await storesOf('support', false)];
    await desk.consentStore.set({ ...RECORD, updatedAt: Date.now() });
    const vaultId = await desk.credentialVault?.ensureVault('nour');

    expect(await support.consentStore.get('nour', 'app', 'loopback')).toMatchObject(RECORD);
    expect(await support.credentialVault?.getVaultId('nour')).toBe(vaultId);
  });

  it('keep the credentials of `this.credentials` for each', async () => {
    const [desk, support] = [await storesOf('desk'), await storesOf('support')];
    await desk.credentialVault?.ensureVault('nour');

    expect(await adapter.keys('mcp:cred:*')).toEqual([`mcp:cred:${DESK}:idx:nour`]);
    expect(await support.credentialVault?.getVaultId('nour')).toBeUndefined();
  });

  it('keep the secrets of `this.secureStore` for each', async () => {
    const auth = { mode: 'local', tokenStorage: { adapter }, secureStore: { adapter } };
    const [desk, support] = [await storesOf('desk', true, { auth }), await storesOf('support', true, { auth })];
    await desk.secureStoreBackend?.set('global', 'token', '"of the desk"');

    expect(await desk.secureStoreBackend?.get('global', 'token')).toBe('"of the desk"');
    expect(await support.secureStoreBackend?.get('global', 'token')).toBeNull();
  });
});

describe('the elicitations that wait for an answer', () => {
  const prefixOf = async (storesPerServer: boolean, redis?: object) => {
    await scopeOf('desk', storesPerServer, { elicitation: { enabled: true, ...(redis && { redis }) } });
    return jest.mocked(createElicitationStore).mock.lastCall?.[0]?.keyPrefix;
  };

  it('name the server, unless a prefix is set', async () => {
    expect(await prefixOf(true)).toBe(`mcp:elicit:${DESK}:`);
    expect(await prefixOf(true, { host: 'redis' })).toBe(`mcp:elicit:${DESK}:`);
    expect(await prefixOf(true, { host: 'redis', keyPrefix: 'desk:' })).toBe('desk:');
  });

  it('keep their keys without the option', async () => {
    expect(await prefixOf(false)).toBe('mcp:elicit:');
    expect(await prefixOf(false, { host: 'redis' })).toBe('mcp:');
    expect(await prefixOf(false, { host: 'redis', keyPrefix: 'desk:' })).toBe('desk:');
  });
});

describe('the vault of `authProvidersVault`', () => {
  const namespaceOf = async (storesPerServer: boolean, vault: object) => {
    const scope = await scopeOf('desk', storesPerServer, { authProvidersVault: { enabled: true, ...vault } });
    return (scope.providers.get(AUTH_PROVIDERS_VAULT) as unknown as { namespace: string }).namespace;
  };

  it('names the server, unless a namespace is set', async () => {
    expect(await namespaceOf(true, {})).toBe(`authproviders:${DESK}:`);
    expect(await namespaceOf(true, { namespace: 'team:' })).toBe('team:');
    expect(await namespaceOf(false, {})).toBe('authproviders:');
  });
});

describe('the notice about a store that another server uses', () => {
  const logger = { warn: jest.fn(), debug: jest.fn() };
  const startOf = (serverName: string, storage = adapter) =>
    warnIfStoreIsShared({ storage, serverName, logger: logger as never });

  beforeEach(() => jest.clearAllMocks());

  it('is not given to a server that is alone on its store', async () => {
    await startOf('desk');
    await startOf('desk');

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('names the option once a server of another name starts on the store', async () => {
    await startOf('desk');
    await startOf('support');

    expect(logger.warn.mock.calls).toEqual([[sharedStoreWarning('support', 'desk')]]);
    expect(sharedStoreWarning('support', 'desk')).toContain('future: { storesPerServer: true }');
  });

  it('does not stop the start when the store cannot be read', async () => {
    const storage = { get: jest.fn().mockRejectedValue(new Error('down')) } as unknown as MemoryStorageAdapter;

    await expect(startOf('desk', storage)).resolves.toBeUndefined();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('is checked at startup only while the option is not set', async () => {
    await scopeOf('desk', true);
    await scopeOf('desk', false);
    expect(await adapter.get('store-server')).toBeNull();

    await scopeOf('desk', undefined);
    expect(await adapter.get('store-server')).toBe('desk');
  });
});
