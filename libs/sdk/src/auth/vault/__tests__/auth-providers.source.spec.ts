/**
 * `authProvidersVault.source`: credentials that live outside the vault, in a connection platform or a secret manager
 * (#1631). The example source below stands in for one, such as Nango, keeping one connection per user and provider.
 */
import 'reflect-metadata';

import {
  AUTH_PROVIDERS_VAULT,
  CredentialChangeRefusedError,
  type Credential,
  type CredentialPrincipal,
  type CredentialProviderConfig,
  type CredentialSource,
  type CredentialSourceRequest,
} from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Tool, ToolContext } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

/** An example connection platform: one connection per tenant, user and provider. */
class ExampleConnectionPlatform implements CredentialSource {
  readonly connections = new Map<string, Credential>();
  readonly reads: CredentialSourceRequest[] = [];

  connect(user: CredentialPrincipal, provider: string, credential: Credential): void {
    this.connections.set(this.idOf(user, provider), credential);
  }

  async get(request: CredentialSourceRequest): Promise<Credential | null> {
    this.reads.push(request);
    return request.user ? (this.connections.get(this.idOf(request.user, request.provider)) ?? null) : null;
  }

  async set(request: CredentialSourceRequest, credential: Credential): Promise<void> {
    if (request.user) this.connections.set(this.idOf(request.user, request.provider), credential);
  }

  async delete(request: CredentialSourceRequest): Promise<void> {
    if (request.user) this.connections.delete(this.idOf(request.user, request.provider));
  }

  async deleteUser(user: CredentialPrincipal): Promise<void> {
    for (const id of [...this.connections.keys()]) {
      if (id.startsWith(`${user.tenantId ?? ''}/${user.sub}/`)) this.connections.delete(id);
    }
  }

  private idOf(user: CredentialPrincipal, provider: string): string {
    return `${user.tenantId ?? ''}/${user.sub}/${provider}`;
  }
}

const apiKey = (key: string) => ({ type: 'api_key' as const, key, headerName: 'X-Api-Key' });

@Tool({ name: 'key_of', inputSchema: { provider: z.string() } })
class KeyOfTool extends ToolContext {
  async execute({ provider }: { provider: string }) {
    const resolved = await this.authProviders.get(provider);
    return { key: resolved?.credential.type === 'api_key' ? resolved.credential.key : null };
  }
}

@Tool({
  name: 'change',
  inputSchema: {
    change: z.enum(['set', 'revoke', 'revoke-all']),
    key: z.string().optional(),
    provider: z.string().optional(),
  },
})
class ChangeTool extends ToolContext {
  async execute({
    change,
    key,
    provider = 'crm',
  }: {
    change: 'set' | 'revoke' | 'revoke-all';
    key?: string;
    provider?: string;
  }) {
    try {
      if (change === 'set') await this.authProviders.set(provider, apiKey(key ?? ''));
      if (change === 'revoke') await this.authProviders.revoke(provider);
      if (change === 'revoke-all') await this.authProviders.revokeAll();
      return { changed: change, refused: null };
    } catch (error) {
      if (!(error instanceof CredentialChangeRefusedError)) return { changed: null, failed: (error as Error).message };
      return { changed: null, refused: error.message };
    }
  }
}

@App({ id: 'desk', name: 'Desk', tools: [KeyOfTool, ChangeTool] })
class DeskApp {}

const factoryCalls: string[] = [];
const crm: CredentialProviderConfig = {
  name: 'crm',
  scope: 'user',
  loading: 'lazy',
  factory: async ({ userSub }) => {
    factoryCalls.push(userSub ?? 'anonymous');
    return null;
  },
};

/** The issuer of a user a host names without one. */
const ISSUER = 'direct';
const alice: CredentialPrincipal = { sub: 'alice', issuer: ISSUER };
const asAlice = { authContext: { sessionId: 'alice-session', user: { sub: 'alice', iss: ISSUER } } };

let platform: ExampleConnectionPlatform;
let server: DirectMcpServer;

async function keyOf(provider = 'crm'): Promise<unknown> {
  return ((await server.callTool('key_of', { provider }, asAlice)).structuredContent as { key: unknown }).key;
}

async function restartWith(source: CredentialSource, providers = [crm]): Promise<void> {
  await server.dispose();
  server = await FrontMcpInstance.createDirect({
    info: { name: 'vault-source', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    authProvidersVault: { redactToolResults: false, providers, source },
  } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
}

beforeEach(async () => {
  factoryCalls.length = 0;
  platform = new ExampleConnectionPlatform();
  server = await FrontMcpInstance.createDirect({
    info: { name: 'vault-source', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    authProvidersVault: { redactToolResults: false, providers: [crm], source: platform },
  } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
});

afterEach(async () => server.dispose());

describe('authProvidersVault.source', () => {
  it("is asked for the caller's credential before the factory, and what it returns is kept", async () => {
    platform.connect(alice, 'crm', apiKey('crm-from-platform'));

    expect([await keyOf(), await keyOf()]).toEqual(['crm-from-platform', 'crm-from-platform']);
    expect(platform.reads).toEqual([{ provider: 'crm', scope: 'user', user: alice, sessionId: 'alice-session' }]);
    expect(factoryCalls).toEqual([]);
  });

  it('leaves the factory to answer when it has no credential', async () => {
    expect(await keyOf()).toBeNull();
    expect(factoryCalls).toEqual(['alice']);
  });

  it('gets the credential the caller sets, and loses the one they revoke', async () => {
    await server.callTool('change', { change: 'set', key: 'crm-set-by-alice' }, asAlice);
    const afterSet = platform.connections.get('/alice/crm');
    await server.callTool('change', { change: 'revoke' }, asAlice);

    expect({ afterSet, afterRevoke: platform.connections.has('/alice/crm'), key: await keyOf() }).toEqual({
      afterSet: apiKey('crm-set-by-alice'),
      afterRevoke: false,
      key: null,
    });
  });

  it("loses the caller's credentials on revokeAll()", async () => {
    platform.connect(alice, 'crm', apiKey('crm-from-platform'));

    await server.callTool('change', { change: 'revoke-all' }, asAlice);

    expect(platform.connections.size).toBe(0);
  });

  it("loses a user's credentials on vault.deleteUser()", async () => {
    platform.connect(alice, 'crm', apiKey('crm-from-platform'));
    platform.connect({ sub: 'bob' }, 'crm', apiKey('crm-bob'));

    await server.scope.providers.get(AUTH_PROVIDERS_VAULT).deleteUser(alice);

    expect([...platform.connections.keys()]).toEqual(['/bob/crm']);
  });

  it('needs only get(): the vault keeps what the caller sets', async () => {
    await server.dispose();
    server = await FrontMcpInstance.createDirect({
      info: { name: 'vault-source', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      authProvidersVault: { redactToolResults: false, providers: [crm], source: { get: async () => null } },
    } as Parameters<typeof FrontMcpInstance.createDirect>[0]);

    await server.callTool('change', { change: 'set', key: 'crm-in-vault' }, asAlice);

    expect(await keyOf()).toBe('crm-in-vault');
  });

  it('refuses to revoke a credential a source without delete() keeps, and changes nothing', async () => {
    const readOnly = { get: async (request: CredentialSourceRequest) => platform.get(request) };
    await restartWith(readOnly);
    platform.connect(alice, 'crm', apiKey('crm-read-only'));

    const revoke = await server.callTool('change', { change: 'revoke' }, asAlice);
    const revokeAll = await server.callTool('change', { change: 'revoke-all' }, asAlice);

    expect([revoke.structuredContent, revokeAll.structuredContent]).toEqual([
      { changed: null, refused: expect.stringContaining('has no delete()') },
      { changed: null, refused: expect.stringContaining('has no delete()') },
    ]);
    expect(await keyOf()).toBe('crm-read-only');
  });

  it('revokes with a source without delete() that keeps nothing for the caller', async () => {
    await restartWith({ get: async () => null });
    await server.callTool('change', { change: 'set', key: 'crm-in-vault' }, asAlice);

    expect((await server.callTool('change', { change: 'revoke' }, asAlice)).structuredContent).toEqual({
      changed: 'revoke',
      refused: null,
    });
    expect(await keyOf()).toBeNull();
  });

  it('treats an expired credential from the source as none, and asks the factory', async () => {
    platform.connect(alice, 'crm', { type: 'bearer', token: 'expired', expiresAt: Date.now() - 1_000 });

    expect(await keyOf()).toBeNull();
    expect(factoryCalls).toEqual(['alice']);
  });

  it('revokes past an expired credential a source without delete() keeps', async () => {
    const readOnly = { get: async (request: CredentialSourceRequest) => platform.get(request) };
    await restartWith(readOnly);
    await server.callTool('change', { change: 'set', key: 'crm-in-vault' }, asAlice);
    platform.connect(alice, 'crm', { type: 'bearer', token: 'expired', expiresAt: Date.now() - 1_000 });

    const revoke = await server.callTool('change', { change: 'revoke' }, asAlice);
    await server.callTool('change', { change: 'set', key: 'crm-again' }, asAlice);
    const revokeAll = await server.callTool('change', { change: 'revoke-all' }, asAlice);

    expect([revoke.structuredContent, revokeAll.structuredContent]).toEqual([
      { changed: 'revoke', refused: null },
      { changed: 'revoke-all', refused: null },
    ]);
    expect(await keyOf()).toBeNull();
  });

  it('on revokeAll(), revokes in the vault what the source deleted, and keeps what it failed to delete', async () => {
    const billing: CredentialProviderConfig = { ...crm, name: 'billing' };
    const failsForBilling: CredentialSource = {
      get: (request) => platform.get(request),
      set: (request, credential) => platform.set(request, credential),
      delete: async (request) => {
        if (request.provider === 'billing') throw new Error('billing connection is locked');
        await platform.delete(request);
      },
    };
    await restartWith(failsForBilling, [crm, billing]);
    await server.callTool('change', { change: 'set', key: 'crm-key' }, asAlice);
    await server.callTool('change', { change: 'set', key: 'billing-key', provider: 'billing' }, asAlice);

    const revokeAll = await server.callTool('change', { change: 'revoke-all' }, asAlice);

    // The source's own message is logged only at debug (#1675)
    expect(revokeAll.structuredContent).toEqual({
      changed: null,
      failed: 'authProvidersVault.source failed on the credential of auth provider "billing"',
    });
    expect({
      crm: await keyOf('crm'),
      billing: await keyOf('billing'),
      source: [...platform.connections.keys()],
    }).toEqual({
      crm: null,
      billing: 'billing-key',
      source: ['/alice/billing'],
    });
  });

  it('on revokeAll(), keeps revoking in the vault after one revocation there fails, and reports both failures', async () => {
    const notes: CredentialProviderConfig = { ...crm, name: 'notes' };
    const billing: CredentialProviderConfig = { ...crm, name: 'billing' };
    const failsForBilling: CredentialSource = {
      get: (request) => platform.get(request),
      set: (request, credential) => platform.set(request, credential),
      delete: async (request) => {
        if (request.provider === 'billing') throw new Error('billing connection is locked');
        await platform.delete(request);
      },
    };
    await restartWith(failsForBilling, [crm, notes, billing]);
    for (const provider of ['crm', 'notes', 'billing']) {
      await server.callTool('change', { change: 'set', key: `${provider}-key`, provider }, asAlice);
    }
    const vault = server.scope.providers.get(AUTH_PROVIDERS_VAULT);
    const revoke = vault.revokeCredential.bind(vault);
    const revokeSpy = jest.spyOn(vault, 'revokeCredential').mockImplementation(async (sessionId, provider, ...rest) => {
      if (provider === 'crm') throw new Error('vault unavailable');
      return revoke(sessionId, provider, ...rest);
    });

    try {
      const revokeAll = await server.callTool('change', { change: 'revoke-all' }, asAlice);

      expect(revokeAll.structuredContent).toEqual({
        changed: null,
        failed: 'revokeAll() could not revoke the credentials of "billing", "crm"',
      });
      expect(revokeSpy.mock.calls.map(([, provider]) => provider).sort()).toEqual(['crm', 'notes']);
    } finally {
      revokeSpy.mockRestore();
    }
    expect({ notes: await keyOf('notes'), billing: await keyOf('billing') }).toEqual({
      notes: null,
      billing: 'billing-key',
    });
  });

  it('keeps and uses the credential set() gives when the source fails to store it, and says so', async () => {
    const failingWrite: CredentialSource = {
      get: (request) => platform.get(request),
      set: async () => {
        throw new Error('platform unavailable');
      },
      delete: (request) => platform.delete(request),
    };
    await restartWith(failingWrite);
    platform.connect(alice, 'crm', apiKey('crm-old'));

    const set = await server.callTool('change', { change: 'set', key: 'crm-new' }, asAlice);

    expect(set.structuredContent).toEqual({
      changed: null,
      failed: expect.stringContaining('is kept and in use, but authProvidersVault.source could not store it'),
    });
    expect(await keyOf()).toBe('crm-new');
  });

  it("runs a caller's changes one after another, so the source and the vault keep the same credential", async () => {
    let slowFirstWrite = true;
    const slowSource: CredentialSource = {
      get: (request) => platform.get(request),
      set: async (request, credential) => {
        if (slowFirstWrite) {
          slowFirstWrite = false;
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        await platform.set(request, credential);
      },
      delete: (request) => platform.delete(request),
    };
    await restartWith(slowSource);

    await Promise.all([
      server.callTool('change', { change: 'set', key: 'first' }, asAlice),
      new Promise((resolve) => setTimeout(resolve, 5)).then(() =>
        server.callTool('change', { change: 'set', key: 'second' }, asAlice),
      ),
    ]);

    expect({ vault: await keyOf(), source: platform.connections.get('/alice/crm') }).toEqual({
      vault: 'second',
      source: apiKey('second'),
    });
  });

  it('refuses a source without get() at startup', async () => {
    await expect(
      FrontMcpInstance.createDirect({
        info: { name: 'vault-source', version: '1.0.0' },
        apps: [DeskApp],
        logging: { level: LogLevel.Off },
        authProvidersVault: { providers: [crm], source: { set: async () => undefined } },
      } as unknown as Parameters<typeof FrontMcpInstance.createDirect>[0]),
    ).rejects.toThrow(/authProvidersVault.source must implement CredentialSource/);
  });

  it('refuses a source with deleteIf() but no delete() at startup', async () => {
    await expect(
      FrontMcpInstance.createDirect({
        info: { name: 'vault-source', version: '1.0.0' },
        apps: [DeskApp],
        logging: { level: LogLevel.Off },
        authProvidersVault: {
          providers: [crm],
          source: { get: async () => null, deleteIf: async () => true },
        },
      }),
    ).rejects.toThrow(/deleteIf\(\) without delete\(\)/);
  });
});
