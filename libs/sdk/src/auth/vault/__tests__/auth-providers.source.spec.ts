/**
 * `authProvidersVault.source`: credentials that live outside the vault, in a connection platform or a secret manager
 * (#1631). The example source below stands in for one, such as Nango, keeping one connection per user and provider.
 */
import 'reflect-metadata';

import {
  AUTH_PROVIDERS_VAULT,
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

@Tool({ name: 'change', inputSchema: { change: z.enum(['set', 'revoke', 'revoke-all']), key: z.string().optional() } })
class ChangeTool extends ToolContext {
  async execute({ change, key }: { change: 'set' | 'revoke' | 'revoke-all'; key?: string }) {
    if (change === 'set') await this.authProviders.set('crm', apiKey(key ?? ''));
    if (change === 'revoke') await this.authProviders.revoke('crm');
    if (change === 'revoke-all') await this.authProviders.revokeAll();
    return { changed: change };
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

const ISSUER = 'https://idp.example.com';
const alice: CredentialPrincipal = { sub: 'alice', issuer: ISSUER };
const asAlice = { authContext: { sessionId: 'alice-session', user: { sub: 'alice', iss: ISSUER } } };

let platform: ExampleConnectionPlatform;
let server: DirectMcpServer;

async function keyOf(provider = 'crm'): Promise<unknown> {
  return ((await server.callTool('key_of', { provider }, asAlice)).structuredContent as { key: unknown }).key;
}

beforeEach(async () => {
  factoryCalls.length = 0;
  platform = new ExampleConnectionPlatform();
  server = await FrontMcpInstance.createDirect({
    info: { name: 'vault-source', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    authProvidersVault: { providers: [crm], source: platform },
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
      authProvidersVault: { providers: [crm], source: { get: async () => null } },
    } as Parameters<typeof FrontMcpInstance.createDirect>[0]);

    await server.callTool('change', { change: 'set', key: 'crm-in-vault' }, asAlice);

    expect(await keyOf()).toBe('crm-in-vault');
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
});
