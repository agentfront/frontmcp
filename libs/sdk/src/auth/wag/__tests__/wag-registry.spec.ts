import {
  AuthoritiesContextBuilder,
  RegistryForbiddenError,
  WagRegistry,
  wagRegistryMacKey,
  type WagRegistryAuditRecord,
} from '@frontmcp/auth';
import { CloudflareKvStorageAdapter, MemoryStorageAdapter } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../../common';
import type { FrontMcpContext } from '../../../context/frontmcp-context';
import { createAuthoritiesEngine } from '../../../front-mcp/authorities-engine';
import { ContextWagRegistry, type WagRegistryContextDeps } from '../wag-registry.context';
import {
  checkWagRegistrySecret,
  checkWagRegistryTenantSetup,
  prepareWagRegistryStore,
  WagStartupError,
} from '../wag-startup';

const ENTRY = {
  id: 'acme',
  issuer: 'https://wip.example.com',
  jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }] },
};

const logger = { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } as unknown as FrontMcpLogger;

async function registryDeps(overrides: Partial<WagRegistryContextDeps> = {}) {
  const store = new MemoryStorageAdapter();
  await store.connect();
  const audits: WagRegistryAuditRecord[] = [];
  const registry = new WagRegistry({
    store,
    macKey: wagRegistryMacKey(new TextEncoder().encode('a-jwt-secret-of-at-least-thirty-two-bytes')),
    options: { admins: { roles: { any: ['registry-admin'] } } },
    staticEntries: [],
    maxAccessTokenTtlSeconds: 3600,
    audit: (record) => audits.push(record),
  });
  const engine = createAuthoritiesEngine({});
  const deps: WagRegistryContextDeps = {
    registry,
    admins: { roles: { any: ['registry-admin'] } },
    engine: () => engine,
    contextBuilder: () => new AuthoritiesContextBuilder(),
    asksByFormElicitation: () => true,
    ...overrides,
  };
  return { deps, audits };
}

function contextOf(
  claims: Record<string, unknown>,
  options: { kind?: string; elicit?: jest.Mock; tenant?: string } = {},
): FrontMcpContext {
  const elicit = options.elicit ?? jest.fn(async () => ({ status: 'accept', content: {} }));
  return {
    requestId: 'req-9',
    sessionId: 'session-1',
    authInfo: {
      token: 'token',
      clientId: 'client',
      scopes: [],
      user: claims,
      extra: {
        ...(options.kind !== undefined && { principal: { kind: options.kind, sub: claims['sub'] } }),
        ...(options.tenant !== undefined && { tenant: options.tenant }),
        authorization: { claims },
      },
    },
    getMrtrExchange: () => undefined,
    transport: { supportsElicit: true, elicit },
  } as unknown as FrontMcpContext;
}

describe('ContextWagRegistry', () => {
  it('writes as a person who passes registry.admins, after the person confirms by elicitation', async () => {
    const { deps, audits } = await registryDeps();
    const elicit = jest.fn(async (_message: string) => ({ status: 'accept', content: {} }));
    const registry = new ContextWagRegistry(
      contextOf({ sub: 'root', roles: ['registry-admin'], email: 'root@example.com' }, { kind: 'person', elicit }),
      deps,
    );

    const { entry } = await registry.add(ENTRY);
    expect(entry.status).toBe('active');
    expect(elicit).toHaveBeenCalledTimes(1);
    expect(elicit.mock.calls[0]?.[0]).toContain("registry entry 'acme'");
    expect(audits).toMatchObject([{ action: 'add', actor: 'root', requestId: 'req-9' }]);
  });

  it('refuses a machine caller', async () => {
    const { deps } = await registryDeps();
    const registry = new ContextWagRegistry(
      contextOf({ sub: 'wag:acme:agent', roles: ['registry-admin'] }, { kind: 'machine' }),
      deps,
    );

    await expect(registry.add(ENTRY)).rejects.toBeInstanceOf(RegistryForbiddenError);
    await expect(registry.list()).rejects.toBeInstanceOf(RegistryForbiddenError);
  });

  it('refuses a tool write from a client that cannot elicit, before anything is stored', async () => {
    const { deps, audits } = await registryDeps({ asksByFormElicitation: () => false });
    const registry = new ContextWagRegistry(
      contextOf({ sub: 'root', roles: ['registry-admin'], email: 'root@example.com' }, { kind: 'person' }),
      deps,
    );

    await expect(registry.add(ENTRY)).rejects.toThrow('cannot show a form elicitation');
    expect(audits).toEqual([]);
    expect((await registry.list()).entries).toEqual([]);
  });

  it('refuses a write the person declines', async () => {
    const { deps } = await registryDeps();
    const elicit = jest.fn(async () => ({ status: 'decline' }));
    const registry = new ContextWagRegistry(
      contextOf({ sub: 'root', roles: ['registry-admin'], email: 'root@example.com' }, { kind: 'person', elicit }),
      deps,
    );

    await expect(registry.add(ENTRY)).rejects.toThrow('did not confirm');
  });

  it("makes a person without the admin rule a tenant admin of the caller's tenant", async () => {
    const { deps } = await registryDeps();
    const registry = new ContextWagRegistry(
      contextOf({ sub: 'alice', email: 'alice@example.com' }, { kind: 'person', tenant: 'tenant-a' }),
      deps,
    );

    const { entry, activationValue } = await registry.add({
      id: 'acme',
      issuer: 'https://wip.example.com',
      discovery: true,
    });
    expect(entry).toMatchObject({ status: 'pending', tenant: 'tenant-a' });
    expect(activationValue).toEqual(expect.any(String));
    await expect(registry.approve('acme')).rejects.toBeInstanceOf(RegistryForbiddenError);
  });
});

describe('WAG registry startup', () => {
  it('fails with a KV store, which has no compare-and-set', async () => {
    const kv = new CloudflareKvStorageAdapter({
      namespace: {
        get: async () => null,
        put: async () => undefined,
        delete: async () => undefined,
        list: async () => ({ keys: [], list_complete: true }),
      } as never,
    });
    await kv.connect();

    await expect(
      prepareWagRegistryStore({
        persistent: kv,
        deployment: 'standalone',
        logger,
        memory: async () => new MemoryStorageAdapter(),
      }),
    ).rejects.toThrow('compare-and-set');
  });

  it('fails in memory in a distributed deployment, and warns in a single one', async () => {
    const memory = async () => {
      const store = new MemoryStorageAdapter();
      await store.connect();
      return store;
    };

    await expect(
      prepareWagRegistryStore({ persistent: undefined, deployment: 'distributed', logger, memory }),
    ).rejects.toBeInstanceOf(WagStartupError);
    await expect(
      prepareWagRegistryStore({ persistent: undefined, deployment: 'standalone', logger, memory }),
    ).resolves.toBeInstanceOf(MemoryStorageAdapter);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('lost on restart'));
  });

  it('fails with the random per-process secret', () => {
    expect(() => checkWagRegistrySecret(false)).toThrow('set JWT_SECRET');
    expect(() => checkWagRegistrySecret(true)).not.toThrow();
  });

  it('fails when auth.tenant cannot read back the tenant of a stored entry', () => {
    const grants = { issuers: [], registry: { admins: [] } };

    expect(() => checkWagRegistryTenantSetup(grants, () => undefined, {})).toThrow(WagStartupError);
    expect(() => checkWagRegistryTenantSetup(grants, 'org', {})).not.toThrow();
  });
});
