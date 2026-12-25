/**
 * `this.authProviders.set()`, `rotate()`, `revoke()`, `revokeAll()` and the vault's `deleteUser()` change the caller's
 * kept credentials, on every instance that shares the store, and report each change (#1631).
 */
import 'reflect-metadata';

import {
  AUTH_PROVIDERS_VAULT,
  CredentialChangeRefusedError,
  type CredentialChangeEvent,
  type CredentialProviderConfig,
} from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import { createTestJwtIssuer, type TestJwtIssuer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { connect } from '../../../direct/connect';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { CREDENTIAL_CHANGES } from '../credential-changes';

const apiKey = (key: string) => ({ type: 'api_key' as const, key, headerName: 'X-Api-Key' });

@Tool({ name: 'connect', inputSchema: { provider: z.string(), key: z.string() } })
class ConnectTool extends ToolContext {
  async execute({ provider, key }: { provider: string; key: string }) {
    try {
      await this.authProviders.set(provider, apiKey(key));
      return { error: null };
    } catch (error) {
      return { error: error instanceof CredentialChangeRefusedError ? error.message : String(error) };
    }
  }
}

@Tool({ name: 'rotate', inputSchema: { provider: z.string(), key: z.string() } })
class RotateTool extends ToolContext {
  async execute({ provider, key }: { provider: string; key: string }) {
    await this.authProviders.rotate(provider, apiKey(key));
    return { rotated: true };
  }
}

@Tool({ name: 'disconnect', inputSchema: { provider: z.string() } })
class DisconnectTool extends ToolContext {
  async execute({ provider }: { provider: string }) {
    await this.authProviders.revoke(provider);
    return { disconnected: true };
  }
}

@Tool({ name: 'disconnect_all', inputSchema: {} })
class DisconnectAllTool extends ToolContext {
  async execute() {
    return { providers: (await this.authProviders.revokeAll()).sort() };
  }
}

@Tool({ name: 'key_of', inputSchema: { provider: z.string() } })
class KeyOfTool extends ToolContext {
  async execute({ provider }: { provider: string }) {
    const resolved = await this.authProviders.get(provider);
    return { key: resolved?.credential.type === 'api_key' ? resolved.credential.key : null };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ConnectTool, RotateTool, DisconnectTool, DisconnectAllTool, KeyOfTool] })
class DeskApp {}

const connectedOnly = (name: string, scope: CredentialProviderConfig['scope']): CredentialProviderConfig => ({
  name,
  scope,
  loading: 'lazy',
  factory: async () => null,
});

const providers = [
  connectedOnly('crm', 'user'),
  connectedOnly('notes', 'session'),
  { ...connectedOnly('billing', 'global'), factory: async () => apiKey('billing-server-key') },
];

/** The issuer of a user a host names without one. */
const ISSUER = 'direct';

function as(sub: string, sessionId = `${sub}-session`) {
  return { authContext: { sessionId, user: { sub, iss: ISSUER } } };
}

function serverOn(storage: MemoryStorageAdapter): Promise<DirectMcpServer> {
  return FrontMcpInstance.createDirect({
    info: { name: 'vault-lifecycle', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    authProvidersVault: { redactToolResults: false, providers, storage: { adapter: storage } },
  } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
}

async function call(server: DirectMcpServer, tool: string, args: object, options = as('alice')) {
  const result = await server.callTool(tool, args as Record<string, unknown>, options);
  return result.structuredContent as Record<string, unknown>;
}

const keyOf = async (server: DirectMcpServer, provider: string, options = as('alice')) =>
  (await call(server, 'key_of', { provider }, options))['key'];

let storage: MemoryStorageAdapter;
let server: DirectMcpServer;
let changes: CredentialChangeEvent[];
const savedVaultSecret = process.env['VAULT_SECRET'];

beforeAll(() => {
  process.env['VAULT_SECRET'] = 'vault-lifecycle-spec-secret';
});

afterAll(() => {
  if (savedVaultSecret === undefined) delete process.env['VAULT_SECRET'];
  else process.env['VAULT_SECRET'] = savedVaultSecret;
});

beforeEach(async () => {
  storage = new MemoryStorageAdapter({ enableSweeper: false });
  server = await serverOn(storage);
  changes = [];
  server.scope.providers.get(CREDENTIAL_CHANGES).on((event) => void changes.push(event));
});

afterEach(async () => server.dispose());

describe('set() and rotate()', () => {
  it("keep the caller's credential, which get() returns from then on, and report set then rotated", async () => {
    await call(server, 'connect', { provider: 'crm', key: 'crm-key-1' });
    const afterSet = await keyOf(server, 'crm');
    await call(server, 'rotate', { provider: 'crm', key: 'crm-key-2' });

    expect({ afterSet, afterRotate: await keyOf(server, 'crm') }).toEqual({
      afterSet: 'crm-key-1',
      afterRotate: 'crm-key-2',
    });
    expect(changes.map(({ type, providers, caller }) => ({ type, providers, caller }))).toEqual([
      {
        type: 'set',
        providers: ['crm'],
        caller: { user: { sub: 'alice', issuer: ISSUER }, sessionId: 'alice-session' },
      },
      {
        type: 'rotated',
        providers: ['crm'],
        caller: { user: { sub: 'alice', issuer: ISSUER }, sessionId: 'alice-session' },
      },
    ]);
  });

  it('keep a user credential for that user only, and a session credential for that session only', async () => {
    await call(server, 'connect', { provider: 'crm', key: 'alice-crm' });
    await call(server, 'connect', { provider: 'notes', key: 'alice-notes' });

    expect({
      bobsCrm: await keyOf(server, 'crm', as('bob')),
      alicesCrmInAnotherSession: await keyOf(server, 'crm', as('alice', 'alice-session-2')),
      alicesNotesInAnotherSession: await keyOf(server, 'notes', as('alice', 'alice-session-2')),
      alicesNotes: await keyOf(server, 'notes'),
    }).toEqual({
      bobsCrm: null,
      alicesCrmInAnotherSession: 'alice-crm',
      alicesNotesInAnotherSession: null,
      alicesNotes: 'alice-notes',
    });
  });

  it('refuse a global credential, which belongs to the server, and an unknown provider', async () => {
    expect(await call(server, 'connect', { provider: 'billing', key: 'x' })).toEqual({
      error: new CredentialChangeRefusedError(
        'billing',
        'set',
        'its scope is global, so it belongs to the server, not the caller',
      ).message,
    });
    expect(await call(server, 'connect', { provider: 'jira', key: 'x' })).toEqual({
      error: new CredentialChangeRefusedError('jira', 'set', 'no provider has that name').message,
    });
    expect(await keyOf(server, 'billing')).toBe('billing-server-key');
    expect(changes).toEqual([]);
  });

  it('refuse a user credential for a caller who is not signed in', async () => {
    expect(await call(server, 'connect', { provider: 'crm', key: 'x' }, as('anon:visitor'))).toEqual({
      error: new CredentialChangeRefusedError('crm', 'set', 'its scope is user, and the caller is not signed in')
        .message,
    });
  });
});

describe('revoke() and revokeAll()', () => {
  it("delete the caller's credential on every instance that shares the store", async () => {
    const other = await serverOn(storage);
    try {
      await call(server, 'connect', { provider: 'crm', key: 'crm-key' });
      const onOther = await keyOf(other, 'crm');
      await call(other, 'disconnect', { provider: 'crm' });

      expect({ onOther, afterRevoke: await keyOf(server, 'crm') }).toEqual({ onOther: 'crm-key', afterRevoke: null });
    } finally {
      await other.dispose();
    }
  });

  it('are seen by a session that read the credential before, in its next request', async () => {
    const other = await serverOn(storage);
    try {
      await call(server, 'connect', { provider: 'crm', key: 'crm-key' });
      const before = await keyOf(server, 'crm');
      await call(other, 'disconnect', { provider: 'crm' });

      expect({ before, after: await keyOf(server, 'crm') }).toEqual({ before: 'crm-key', after: null });
    } finally {
      await other.dispose();
    }
  });

  it("delete every user and session credential of the caller, keep the global one and other users' ones", async () => {
    await call(server, 'connect', { provider: 'crm', key: 'alice-crm' });
    await call(server, 'connect', { provider: 'notes', key: 'alice-notes' });
    await call(server, 'connect', { provider: 'crm', key: 'bob-crm' }, as('bob'));

    expect(await call(server, 'disconnect_all', {})).toEqual({ providers: ['crm', 'notes'] });
    expect({
      crm: await keyOf(server, 'crm'),
      notes: await keyOf(server, 'notes'),
      billing: await keyOf(server, 'billing'),
      bobsCrm: await keyOf(server, 'crm', as('bob')),
    }).toEqual({ crm: null, notes: null, billing: 'billing-server-key', bobsCrm: 'bob-crm' });
    expect(changes.at(-1)).toMatchObject({ type: 'revoked', providers: ['crm', 'notes'] });
  });

  it('report a revoke of one provider', async () => {
    await call(server, 'connect', { provider: 'crm', key: 'crm-key' });
    await call(server, 'disconnect', { provider: 'crm' });

    expect(changes.map(({ type, providers }) => ({ type, providers }))).toEqual([
      { type: 'set', providers: ['crm'] },
      { type: 'revoked', providers: ['crm'] },
    ]);
  });
});

describe('vault.deleteUser()', () => {
  it('deletes every user credential of a user on a server without auth.tenant, by their subject, and reports it', async () => {
    await call(server, 'connect', { provider: 'crm', key: 'alice-crm' });
    await call(server, 'connect', { provider: 'crm', key: 'bob-crm' }, as('bob'));

    const deleted = await server.scope.providers.get(AUTH_PROVIDERS_VAULT).deleteUser({ sub: 'alice' });

    expect(deleted).toEqual(['crm']);
    expect({ alice: await keyOf(server, 'crm'), bob: await keyOf(server, 'crm', as('bob')) }).toEqual({
      alice: null,
      bob: 'bob-crm',
    });
    expect(changes.at(-1)).toMatchObject({
      type: 'user-deleted',
      providers: ['crm'],
      caller: { user: { sub: 'alice' } },
    });
  });
});

describe('the same subject in two tenants, on a transparent server with auth.tenant', () => {
  const AUDIENCE = 'desk-vault';
  let issuer: TestJwtIssuer;
  let shared: MemoryStorageAdapter;

  beforeAll(async () => {
    issuer = await createTestJwtIssuer();
  });

  beforeEach(() => {
    shared = new MemoryStorageAdapter({ enableSweeper: false });
  });

  function tenantServer(): FrontMcpConfigInput {
    return {
      info: { name: 'vault-lifecycle-tenants', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        expectedAudience: AUDIENCE,
        tenant: 'org',
        // A caller without a tenant is served too, to show it never reaches a tenant's credentials
        tenantRequired: false,
      },
      authProvidersVault: { redactToolResults: false, providers, storage: { adapter: shared } },
    } as FrontMcpConfigInput;
  }

  async function callIn(org: string | undefined, tool: string, args: object): Promise<Record<string, unknown>> {
    const token = await issuer.sign({ aud: AUDIENCE, ...(org !== undefined && { org }) }, 'alice');
    const client = await connect(tenantServer(), { authToken: token, mode: 'cli' });
    try {
      const result = (await client.callTool(tool, args as Record<string, unknown>)) as {
        structuredContent: Record<string, unknown>;
      };
      return result.structuredContent;
    } finally {
      await client.close();
    }
  }

  const crmIn = async (org?: string) => (await callIn(org, 'key_of', { provider: 'crm' }))['key'];

  it('never share a credential, and revoking in one tenant keeps the other', async () => {
    await callIn('acme', 'connect', { provider: 'crm', key: 'acme-crm' });
    const globexBefore = await crmIn('globex');
    await callIn('globex', 'connect', { provider: 'crm', key: 'globex-crm' });
    await callIn('globex', 'disconnect', { provider: 'crm' });

    expect({
      globexBefore,
      globexAfter: await crmIn('globex'),
      acme: await crmIn('acme'),
      noTenant: await crmIn(),
    }).toEqual({ globexBefore: null, globexAfter: null, acme: 'acme-crm', noTenant: null });
  });

  it('lose only the credentials of the tenant vault.deleteUser() names', async () => {
    await callIn('acme', 'connect', { provider: 'crm', key: 'acme-crm' });
    await callIn('globex', 'connect', { provider: 'crm', key: 'globex-crm' });
    const admin = await FrontMcpInstance.createDirect(tenantServer());
    try {
      await admin.scope.providers
        .get(AUTH_PROVIDERS_VAULT)
        .deleteUser({ sub: 'alice', issuer: issuer.issuer, tenantId: 'acme' });
    } finally {
      await admin.dispose();
    }

    expect({ acme: await crmIn('acme'), globex: await crmIn('globex') }).toEqual({ acme: null, globex: 'globex-crm' });
  });
});

describe('a credential change listener that fails', () => {
  it('does not fail the change, and the other listeners still run', async () => {
    server.scope.providers.get(CREDENTIAL_CHANGES).on(() => {
      throw new Error('listener down');
    });

    await call(server, 'connect', { provider: 'crm', key: 'crm-key' });

    expect(await keyOf(server, 'crm')).toBe('crm-key');
    expect(changes).toHaveLength(1);
  });
});

describe('a server without authProvidersVault', () => {
  it('builds no CredentialChanges', async () => {
    const plain = await FrontMcpInstance.createDirect({
      info: { name: 'vault-lifecycle-none', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
    try {
      expect(() => plain.scope.providers.get(CREDENTIAL_CHANGES)).toThrow();
    } finally {
      await plain.dispose();
    }
  });
});

describe('a credential load that a rotation overtakes', () => {
  it('keeps the rotated credential, not the one the load returns afterwards', async () => {
    let releaseLoad: () => void = () => undefined;
    let loadStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (loadStarted = resolve));
    const slow: CredentialProviderConfig = {
      name: 'slow',
      scope: 'user',
      loading: 'lazy',
      factory: async () => {
        loadStarted();
        await new Promise<void>((resolve) => (releaseLoad = resolve));
        return apiKey('loaded-before-rotation');
      },
    };
    const racing = await FrontMcpInstance.createDirect({
      info: { name: 'vault-lifecycle-race', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      authProvidersVault: {
        redactToolResults: false,
        providers: [slow],
        storage: { adapter: new MemoryStorageAdapter({ enableSweeper: false }) },
      },
    } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
    try {
      const read = call(racing, 'key_of', { provider: 'slow' });
      await started;
      await call(racing, 'rotate', { provider: 'slow', key: 'rotated' });
      releaseLoad();

      expect({ read: (await read)['key'], next: await keyOf(racing, 'slow') }).toEqual({
        read: 'rotated',
        next: 'rotated',
      });
    } finally {
      await racing.dispose();
    }
  });
});

describe('a credential load when the change mark cannot be read', () => {
  it('keeps nothing it loaded, and answers what the vault keeps', async () => {
    const acquired: string[] = [];
    const counted: CredentialProviderConfig = {
      name: 'counted',
      scope: 'user',
      loading: 'lazy',
      factory: async () => {
        acquired.push('counted');
        return apiKey(`loaded-${acquired.length}`);
      },
    };
    const adapter = new MemoryStorageAdapter({ enableSweeper: false });
    const read = adapter.get.bind(adapter);
    jest
      .spyOn(adapter, 'get')
      .mockImplementation(async (key: string) =>
        key.endsWith('#changed') ? Promise.reject(new Error('store unavailable')) : read(key),
      );
    const unreadable = await FrontMcpInstance.createDirect({
      info: { name: 'vault-lifecycle-unreadable', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      authProvidersVault: { redactToolResults: false, providers: [counted], storage: { adapter } },
    } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
    try {
      expect([await keyOf(unreadable, 'counted'), await keyOf(unreadable, 'counted')]).toEqual([null, null]);
      expect(acquired).toEqual(['counted', 'counted']);
    } finally {
      await unreadable.dispose();
    }
  });
});
