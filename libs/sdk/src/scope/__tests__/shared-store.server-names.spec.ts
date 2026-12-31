/** What servers keep in one store names the server by its `info.name`; a prefix the host sets is used as it is. */
import 'reflect-metadata';

import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { exportJWK, generateKeyPair } from 'jose';

import type { WagRegistry } from '@frontmcp/auth';
import { MemoryStorageAdapter, mkdtemp, rm } from '@frontmcp/utils';

import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import type { LocalPrimaryAuth } from '../../auth/instances/instance.local-primary-auth';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { serverKeyPart } from '../../common/utils/server-keys.utils';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type { Scope } from '../scope.instance';

// The first case starts a server whose code is not compiled yet
jest.setTimeout(30_000);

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
> & { wagRegistryImpl?: WagRegistry };

const DESK = serverKeyPart('desk');
const servers: Array<{ instance: FrontMcpInstance }> = [];
const savedSecret = process.env['JWT_SECRET'];

beforeAll(() => {
  process.env['JWT_SECRET'] = 'shared-store-spec-secret-of-32-chars';
});

afterEach(() => disposeServers(servers.splice(0)));

afterAll(() => {
  if (savedSecret === undefined) delete process.env['JWT_SECRET'];
  else process.env['JWT_SECRET'] = savedSecret;
});

async function scopeOf(name: string, extra: object): Promise<Scope> {
  const config = { info: { name, version: '1.0.0' }, apps: [DeskApp], logging: { level: LogLevel.Off }, ...extra };
  const instance = await FrontMcpInstance.createForGraph(config as unknown as FrontMcpConfigInput);
  servers.push({ instance });
  return instance.getScopes()[0] as Scope;
}

describe('the limits of `throttle`', () => {
  const throttle = { enabled: true, global: { maxRequests: 5, windowMs: 60_000 }, storage: { type: 'memory' } };

  it.each([
    ['names the server', {}, `mcp:guard:${DESK}:`],
    ['is the one the host sets', { keyPrefix: 'mcp:guard:' }, 'mcp:guard:'],
  ])('have a prefix that %s', async (_label, own, keyPrefix) => {
    const scope = await scopeOf('desk', { auth: { mode: 'public' }, throttle: { ...throttle, ...own } });

    expect(scope.rateLimitManager?.config.keyPrefix).toBe(keyPrefix);
  });
});

describe('the token storage of servers in local mode', () => {
  let adapter: MemoryStorageAdapter;

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter({ enableSweeper: false });
    await adapter.connect();
  });

  afterEach(() => adapter.disconnect());

  async function authOf(name: string, extra: object = {}) {
    const auth = { mode: 'local', tokenStorage: { adapter }, ...extra };
    const { auth: localAuth } = await scopeOf(name, { auth });
    await localAuth.ready;
    return localAuth as unknown as OwnStores;
  }

  it('keeps remembered consent and approved apps for each server', async () => {
    const [desk, support, deskAgain] = [await authOf('desk'), await authOf('support'), await authOf('desk')];
    const record = { userSub: 'nour', clientId: 'app', destination: 'loopback', selectedToolIds: [], seenToolIds: [] };

    for (const store of ['consentStore', 'clientApprovalStore'] as const) {
      await desk[store].set({ ...record, updatedAt: Date.now() });
      expect(await support[store].get('nour', 'app', 'loopback')).toBeNull();
      expect(await deskAgain[store].get('nour', 'app', 'loopback')).toMatchObject(record);
    }
  });

  it('keeps the credentials of `this.credentials` for each server', async () => {
    const [desk, support] = [await authOf('desk'), await authOf('support')];
    const vaultId = await desk.credentialVault?.ensureVault('nour');

    expect(vaultId).toEqual(expect.any(String));
    expect(await adapter.keys('mcp:cred:*')).toEqual([`mcp:cred:${DESK}:idx:nour`]);
    expect(await support.credentialVault?.getVaultId('nour')).toBeUndefined();
  });

  it('keeps the secrets of `this.secureStore` for each server, and reads the ones stored before', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'secure-store-names-'));
    const secureStore = { sqlite: { path: join(directory, 'secrets.sqlite') } };
    try {
      const before = await authOf('desk', { secureStore: { ...secureStore, keyPrefix: 'mcp:secret:' } });
      await before.secureStoreBackend?.set('global', 'earlier', '"kept before"');
      const [desk, support] = [await authOf('desk', { secureStore }), await authOf('support', { secureStore })];
      await desk.secureStoreBackend?.set('global', 'token', '"of the desk"');

      expect(await desk.secureStoreBackend?.list('global')).toEqual(['token', 'earlier']);
      expect(await desk.secureStoreBackend?.get('global', 'earlier')).toBe('"kept before"');
      expect(await support.secureStoreBackend?.get('global', 'token')).toBeNull();
    } finally {
      await disposeServers(servers.splice(0));
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('knows the entries of the workload registry for each server', async () => {
    const assertionGrants = { issuers: [], registry: { admins: { roles: { any: ['registry-admin'] } } } };
    const admin = { sub: 'root', kind: 'person' as const, registryAdmin: true, confirm: async () => true };
    const [desk, support, deskAgain] = [
      await authOf('desk', { assertionGrants }),
      await authOf('support', { assertionGrants }),
      await authOf('desk', { assertionGrants }),
    ];
    const jwk = await exportJWK((await generateKeyPair('ES256')).publicKey);
    const jwks = { keys: [{ ...jwk, kid: 'platform-1', alg: 'ES256' }] };
    await desk.wagRegistryImpl?.add(admin, { id: 'agents', issuer: 'https://platform.example.com', jwks });

    expect((await support.wagRegistryImpl?.list(admin))?.entries).toEqual([]);
    expect((await deskAgain.wagRegistryImpl?.list(admin))?.entries).toMatchObject([{ id: 'agents' }]);
  });
});
