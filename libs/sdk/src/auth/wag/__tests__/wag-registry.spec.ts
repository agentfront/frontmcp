import {
  AuthoritiesContextBuilder,
  RegistryConflictError,
  RegistryForbiddenError,
  RegistryValidationError,
  WagRegistry,
  wagRegistryMacKey,
  type WagRegistryActor,
  type WagRegistryAuditRecord,
} from '@frontmcp/auth';
import { CloudflareKvStorageAdapter, MemoryStorageAdapter, StorageNotSupportedError } from '@frontmcp/utils';

import type { FrontMcpLogger } from '../../../common';
import type { FrontMcpContext } from '../../../context/frontmcp-context';
import { InputRequiredSignal } from '../../../errors';
import { createAuthoritiesEngine } from '../../../front-mcp/authorities-engine';
import { MrtrExchange } from '../../../transport/mcp-20260728/mrtr';
import { decodeRequestState } from '../../../transport/mcp-20260728/request-state';
import { ContextWagRegistry, type WagRegistryContextDeps } from '../wag-registry.context';
import {
  checkStaticIdsNotStored,
  checkWagRegistrySecret,
  checkWagRegistryTenantSetup,
  prepareWagRegistryStore,
  resealWagRegistry,
  wagRegistryPreviousSecrets,
  wagRegistryTenantReadsBack,
  WagStartupError,
} from '../wag-startup';

const ENTRY = {
  id: 'acme',
  issuer: 'https://wip.example.com',
  jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }] },
};

const ADMIN: WagRegistryActor = { sub: 'root', kind: 'person', registryAdmin: true, confirm: async () => true };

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

  it('asks again for a second write in one MRTR exchange, with an answer key of its own', async () => {
    const { deps } = await registryDeps();
    const inputKeys: string[] = [];
    const exchange = {
      resolveElicitation: (_pending: unknown, inputKey: string) => {
        inputKeys.push(inputKey);
        return { status: 'accept' };
      },
    };
    const ctx = contextOf({ sub: 'root', roles: ['registry-admin'], email: 'root@example.com' }, { kind: 'person' });
    const registry = new ContextWagRegistry(
      { ...ctx, getMrtrExchange: () => exchange } as unknown as FrontMcpContext,
      deps,
    );

    await registry.add(ENTRY);
    await registry.disable('acme');

    expect(inputKeys).toHaveLength(2);
    expect(new Set(inputKeys).size).toBe(2);
    expect(inputKeys.every((inputKey) => inputKey.startsWith('wag-registry-confirm:'))).toBe(true);
  });

  it('asks again, and says that the entry changed, when it changed between the two rounds of an approval', async () => {
    const { deps } = await registryDeps();
    const tenant = {
      sub: 'alice',
      kind: 'person' as const,
      tenant: 'a',
      registryAdmin: false,
      confirm: async () => true,
    };
    await deps.registry.add(tenant, { id: 'acme', issuer: 'https://wip.example.com', discovery: true });
    const binding = { principal: 'root', binding: 'approve' };

    /** One round of the call: the questions it asks, each with its message, or the approved entry. */
    async function round(state?: string, answered: string[] = []) {
      const decoded = decodeRequestState(state, binding);
      const exchange = new MrtrExchange({
        clientCapabilities: { elicitation: { form: {} } },
        binding,
        inputResponses: Object.fromEntries(answered.map((key) => [key, { action: 'accept', content: {} }])),
        ...(decoded.ok && { carriedResponses: decoded.responses, carriedValues: decoded.carried }),
      });
      const ctx = contextOf({ sub: 'root', roles: ['registry-admin'], email: 'root@example.com' }, { kind: 'person' });
      const registry = new ContextWagRegistry(
        { ...ctx, getMrtrExchange: () => exchange } as unknown as FrontMcpContext,
        deps,
      );
      try {
        return { entry: await registry.approve('acme') };
      } catch (error) {
        if (!(error instanceof InputRequiredSignal)) throw error;
        const questions = Object.entries(error.inputRequests);
        return {
          state: error.requestState,
          keys: questions.map(([key]) => key),
          messages: questions.map(([, { params }]) => (params as { message: string }).message),
        };
      }
    }

    const first = await round();
    expect(first.messages).toEqual(["Approve version 1 of registry entry 'acme', so it issues tokens?"]);
    await deps.registry.update(tenant, 'acme', { maxAgents: 50 });
    const second = await round(first.state, first.keys);
    const afterChange = (version: number) => [
      'The entry changed since you were asked: read it again first. ' +
        `Approve version ${version} of registry entry 'acme', so it issues tokens?`,
    ];
    expect(second.messages).toEqual(afterChange(2));
    const unanswered = await round(second.state);
    expect(unanswered.messages).toEqual(afterChange(2));
    await deps.registry.update(tenant, 'acme', { maxAgents: 60 });
    const third = await round(unanswered.state, unanswered.keys);
    expect(third.messages).toEqual(afterChange(3));
    expect((await round(third.state, third.keys)).entry).toMatchObject({ status: 'active', maxAgents: 60 });
  });

  it('approves only the version the caller names', async () => {
    const { deps } = await registryDeps();
    const root = { sub: 'root', roles: ['registry-admin'], email: 'root@example.com' };
    const registry = new ContextWagRegistry(contextOf(root, { kind: 'person' }), deps);
    await registry.add(ENTRY);
    const { version } = await registry.disable('acme');

    await expect(registry.approve('acme', { version: version - 1 })).rejects.toBeInstanceOf(RegistryConflictError);
    await expect(registry.approve('acme', null as never)).rejects.toBeInstanceOf(RegistryValidationError);
    expect(await registry.approve('acme', { version })).toMatchObject({ status: 'active' });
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

    expect(() => checkWagRegistryTenantSetup(grants, () => undefined)).toThrow(WagStartupError);
    expect(() => checkWagRegistryTenantSetup(grants, 'org')).not.toThrow();
  });

  it('starts with a tenant function that knows only real tenants, and checks each tenant a write stores', () => {
    const grants = { issuers: [], registry: { admins: [] }, tenantClaim: 'org' };
    const knownTenants = (claims: Record<string, unknown>) => (claims['org'] === 'acme' ? 'acme' : undefined);

    expect(() => checkWagRegistryTenantSetup(grants, knownTenants)).not.toThrow();
    const readsBack = wagRegistryTenantReadsBack(grants, knownTenants, {});
    expect(readsBack?.('acme')).toBe(true);
    expect(readsBack?.('globex')).toBe(false);
    expect(wagRegistryTenantReadsBack(grants, undefined, {})).toBeUndefined();
  });

  it('fails with a store that has compare-and-set but no conditional delete', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    jest.spyOn(store, 'deleteIfEquals').mockRejectedValue(new StorageNotSupportedError('deleteIfEquals', 'test'));

    await expect(
      prepareWagRegistryStore({ persistent: store, deployment: 'standalone', logger, memory: async () => store }),
    ).rejects.toThrow('conditional delete');
  });

  it('refuses a static entry whose id a stored entry holds or held', async () => {
    const { deps } = await registryDeps();
    await deps.registry.add(ADMIN, ENTRY);

    await expect(
      checkStaticIdsNotStored(deps.registry, [{ profile: 'wag', id: 'acme', issuer: ENTRY.issuer }]),
    ).rejects.toThrow("entry id 'acme' is the id of a WAG registry entry");
    await expect(
      checkStaticIdsNotStored(deps.registry, [{ profile: 'wag', id: 'fresh', issuer: ENTRY.issuer }]),
    ).resolves.toBeUndefined();
  });

  it('says whether registry.previousSecrets can be removed after sealing values again', async () => {
    const warn = jest.fn();
    const sweepLogger = { warn } as unknown as FrontMcpLogger;
    const { deps } = await registryDeps();

    jest.spyOn(deps.registry, 'resealWithCurrentSecret').mockResolvedValueOnce(0).mockResolvedValueOnce(2);
    await resealWagRegistry(deps.registry, sweepLogger);
    await resealWagRegistry(deps.registry, sweepLogger);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('registry.previousSecrets is no longer needed'));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('2 WAG registry value(s) are not sealed with JWT_SECRET'),
    );
  });
});

describe('wagRegistryPreviousSecrets', () => {
  const current = new TextEncoder().encode(randomHex(32));

  function randomHex(bytes: number): string {
    return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes))).toString('hex');
  }

  function capturingLogger() {
    const warnings: string[] = [];
    const captured = { warn: (message: string) => warnings.push(message) } as unknown as FrontMcpLogger;
    return { logger: captured, warnings };
  }

  it('returns each distinct previous secret, without the current one, with one warning line and no value', () => {
    const previous = randomHex(32);
    const { logger: captured, warnings } = capturingLogger();

    const secrets = wagRegistryPreviousSecrets(
      [previous, previous, new TextDecoder().decode(current)],
      current,
      captured,
      true,
    );

    expect(secrets).toEqual([new TextEncoder().encode(previous)]);
    expect(warnings).toEqual([
      'auth.assertionGrants.registry.previousSecrets holds 1 previous secret(s): registry records sealed with one are ' +
        'read and sealed again with JWT_SECRET; remove them once startup logs that every record is sealed with ' +
        'JWT_SECRET',
    ]);
    expect(warnings.join('\n')).not.toContain(previous);
  });

  it('logs nothing without previous secrets', () => {
    const { logger: captured, warnings } = capturingLogger();

    expect(wagRegistryPreviousSecrets(undefined, current, captured, true)).toEqual([]);
    expect(wagRegistryPreviousSecrets([], current, captured, true)).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('refuses an empty one, and one shorter than 32 bytes in production', () => {
    const short = randomHex(8);
    const { logger: captured } = capturingLogger();

    expect(() => wagRegistryPreviousSecrets(['  '], current, captured, false)).toThrow(
      'auth.assertionGrants.registry.previousSecrets[0] is empty',
    );
    expect(() => wagRegistryPreviousSecrets([randomHex(32), short], current, captured, true)).toThrow(
      new WagStartupError(
        'auth.assertionGrants.registry.previousSecrets[1] is 16 bytes; a JWT_SECRET needs at least 32',
      ),
    );
  });

  it('warns about one shorter than 32 bytes outside production, without its value', () => {
    const short = randomHex(8);
    const { logger: captured, warnings } = capturingLogger();

    expect(wagRegistryPreviousSecrets([short], current, captured, false)).toHaveLength(1);
    expect(warnings[0]).toBe(
      'auth.assertionGrants.registry.previousSecrets[0] is 16 bytes; a JWT_SECRET needs at least 32, which is ' +
        'refused in production',
    );
    expect(warnings.join('\n')).not.toContain(short);
  });
});
