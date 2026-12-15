import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { SqliteStorageAdapter } from '@frontmcp/storage-sqlite';
import { MemoryStorageAdapter, type StorageAdapter } from '@frontmcp/utils';

import type { AssertionGrantEntry } from '../../assertion-grants.types';
import { wagDiscoveryUrls } from '../wag.fetcher';
import { WagError } from '../wag.refusals';
import { WagRegistry, type WagRegistryDeps } from '../wag.registry';
import {
  RegistryConflictError,
  RegistryForbiddenError,
  RegistryValidationError,
  WAG_REGISTRY_INVALID_ENTRY_MESSAGE,
} from '../wag.registry.errors';
import {
  sealWagRegistryValue,
  WAG_REGISTRY_SCHEMA_VERSION,
  wagRegistryIssuerKey,
  wagRegistryMacKey,
} from '../wag.registry.record';
import { wagRegistryRuleScopes, wagStoredEntryPolicy } from '../wag.registry.rules';
import type { WagRegistryActor, WagRegistryAuditRecord, WagStoredEntry } from '../wag.registry.types';
import { WAG_ENTRY_BINDING_KEY_PREFIX } from '../wag.store';
import { WagVerifier } from '../wag.verifier';

const WIP = 'https://wip.example.com';
const AS = 'https://mcp.example.com';
const MAC_KEY = wagRegistryMacKey(new TextEncoder().encode('a-jwt-secret-of-at-least-thirty-two-bytes'));

let signingKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  signingKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256' };
});

const admin = (overrides: Partial<WagRegistryActor> = {}): WagRegistryActor => ({
  sub: 'root',
  kind: 'person',
  registryAdmin: true,
  requestId: 'req-1',
  confirm: async () => true,
  ...overrides,
});

const tenantAdmin = (tenant: string, overrides: Partial<WagRegistryActor> = {}): WagRegistryActor => ({
  sub: `admin-of-${tenant}`,
  kind: 'person',
  tenant,
  registryAdmin: false,
  requestId: 'req-2',
  confirm: async () => true,
  ...overrides,
});

const adminEntry = (fields: Record<string, unknown> = {}) => ({
  id: 'acme',
  issuer: WIP,
  jwks: { keys: [publicJwk] },
  ...fields,
});

const tenantEntry = (fields: Record<string, unknown> = {}) => ({
  id: 'acme',
  issuer: WIP,
  discovery: true,
  ...fields,
});

interface Harness {
  registry: WagRegistry;
  store: StorageAdapter;
  audits: WagRegistryAuditRecord[];
  errors: string[];
}

async function harness(overrides: Partial<WagRegistryDeps> = {}, store?: StorageAdapter): Promise<Harness> {
  const storage = store ?? new MemoryStorageAdapter();
  if (!store) await storage.connect();
  const audits: WagRegistryAuditRecord[] = [];
  const errors: string[] = [];
  const registry = new WagRegistry({
    store: storage,
    macKey: MAC_KEY,
    options: { admins: { roles: { any: ['registry-admin'] } } },
    staticEntries: [],
    allowedScopes: ['tickets:read', 'tickets:write'],
    maxAccessTokenTtlSeconds: 3600,
    audit: (record) => audits.push(record),
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: (message: string) => errors.push(message) },
    production: false,
    ...overrides,
  });
  return { registry, store: storage, audits, errors };
}

async function problemsOf(promise: Promise<unknown>): Promise<readonly string[] | string> {
  try {
    await promise;
    return 'accepted';
  } catch (error) {
    if (error instanceof RegistryValidationError) return error.problems;
    return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  }
}

describe('WagRegistry writers', () => {
  it('refuses a machine or anonymous caller', async () => {
    const { registry } = await harness();

    await expect(registry.add(admin({ kind: 'machine' }), adminEntry())).rejects.toBeInstanceOf(RegistryForbiddenError);
    await expect(registry.add(admin({ kind: 'anonymous', sub: '' }), adminEntry())).rejects.toBeInstanceOf(
      RegistryForbiddenError,
    );
    await expect(registry.list(admin({ kind: 'machine' }))).rejects.toBeInstanceOf(RegistryForbiddenError);
  });

  it('refuses a write the person did not confirm, or one with no way to confirm', async () => {
    const { registry } = await harness();

    await expect(registry.add(admin({ confirm: async () => false }), adminEntry())).rejects.toBeInstanceOf(
      RegistryForbiddenError,
    );
    await expect(registry.add(admin({ confirm: undefined }), adminEntry())).rejects.toBeInstanceOf(
      RegistryForbiddenError,
    );
    // A declined add gives its id back
    await expect(registry.add(admin(), adminEntry())).resolves.toBeDefined();
  });

  it('refuses a person with neither the admin rule nor a tenant', async () => {
    const { registry } = await harness();

    await expect(registry.add(tenantAdmin('a', { tenant: undefined }), tenantEntry())).rejects.toBeInstanceOf(
      RegistryForbiddenError,
    );
  });

  it('emits one audit record with before and after for add, update, approve, disable and remove', async () => {
    const { registry, audits } = await harness();
    const added = await registry.add(tenantAdmin('a'), tenantEntry({ scopes: ['tickets:read'] }));
    await registry.update(tenantAdmin('a'), 'acme', { scopes: [] });
    await registry.approve(admin(), 'acme');
    await registry.disable(tenantAdmin('a'), 'acme');
    await registry.remove(admin(), 'acme');

    expect(audits.map((record) => record.action)).toEqual(['add', 'update', 'approve', 'disable', 'remove']);
    expect(audits[0]).toMatchObject({
      actor: 'admin-of-a',
      tenant: 'a',
      entry: 'acme',
      before: null,
      requestId: 'req-2',
    });
    expect(audits[0]?.after).toMatchObject({ status: 'pending', tenant: 'a' });
    expect(audits[1]?.before).toMatchObject({ scopes: ['tickets:read'] });
    expect(audits[1]?.after).toMatchObject({ scopes: [] });
    expect(audits[2]).toMatchObject({ before: { status: 'pending' }, after: { status: 'active' } });
    expect(audits[3]).toMatchObject({ before: { status: 'active' }, after: { status: 'disabled' } });
    expect(audits[4]).toMatchObject({ actor: 'root', before: { status: 'disabled' }, after: null });
    for (const record of audits) expect(Date.parse(record.time)).not.toBeNaN();
    expect(added.activationValue).toEqual(expect.any(String));
  });
});

describe('WagRegistry tenant rules', () => {
  it("refuses tenant B from a tenant-A caller, and stores the caller's tenant when none is given", async () => {
    const { registry } = await harness();

    expect(await problemsOf(registry.add(tenantAdmin('A'), tenantEntry({ tenant: 'B' })))).toEqual([
      "tenant must be the caller's tenant",
    ]);
    expect(await problemsOf(registry.add(tenantAdmin('A'), tenantEntry({ audTenants: { x: 'B' } })))).toEqual([
      "every audTenants value must be the caller's tenant",
    ]);
    const { entry } = await registry.add(tenantAdmin('A'), tenantEntry());
    expect(entry.tenant).toBe('A');
    expect(entry.status).toBe('pending');
  });

  it("hides another tenant's entry from a tenant admin", async () => {
    const { registry } = await harness();
    await registry.add(tenantAdmin('A'), tenantEntry());

    expect(await registry.get(tenantAdmin('B'), 'acme')).toBeUndefined();
    expect((await registry.list(tenantAdmin('B'))).entries).toEqual([]);
    await expect(registry.disable(tenantAdmin('B'), 'acme')).rejects.toBeInstanceOf(RegistryConflictError);
    expect(await registry.get(tenantAdmin('A'), 'acme')).toMatchObject({ id: 'acme' });
    expect(await registry.get(admin(), 'acme')).toMatchObject({ id: 'acme' });
  });

  it('lets only a registry admin approve', async () => {
    const { registry } = await harness();
    await registry.add(tenantAdmin('A'), tenantEntry());

    await expect(registry.approve(tenantAdmin('A'), 'acme')).rejects.toBeInstanceOf(RegistryForbiddenError);
  });

  it('refuses a tenant without auth.tenant', async () => {
    const { registry } = await harness({ tenantsAllowed: false });

    expect(await problemsOf(registry.add(admin(), adminEntry({ tenant: 'A' })))).toEqual([
      'tenant and audTenants need auth.tenant, the claim WAG tokens carry their tenant in',
    ]);
  });
});

describe('WagRegistry write rules', () => {
  it.each([
    ['subjectPrefix', { subjectPrefix: 'acme:' }, 'subjectPrefix cannot be set'],
    ['a policy function', { policy: () => undefined }, 'policy cannot be set'],
    ['a policy object', { policy: { allow: true } }, 'policy cannot be set'],
    ['a scope pattern', { scopes: ['tickets:*'] }, "must be a literal scope token, without '*'"],
    ['a day-long token', { accessTokenTtlSeconds: 86400 }, 'accessTokenTtlSeconds must be'],
    ['a 301 s assertion', { maxAssertionLifetimeSeconds: 301 }, 'maxAssertionLifetimeSeconds must be'],
    ['allowLoopback', { allowLoopback: true }, 'allowLoopback cannot be set'],
    ['an http issuer', { issuer: 'http://127.0.0.1:9000' }, 'issuer must use https'],
    ['an unknown field', { status: 'active' }, 'status cannot be set'],
  ])('refuses %s', async (_name, fields, problem) => {
    const { registry } = await harness();

    const problems = await problemsOf(registry.add(admin(), adminEntry(fields)));
    expect(Array.isArray(problems) && problems.some((text) => text.includes(problem))).toBe(true);
  });

  it("refuses jwksUri or jwks in a tenant admin's entry, and apps", async () => {
    const { registry } = await harness();

    for (const fields of [{ discovery: undefined, jwksUri: `${WIP}/jwks` }, { apps: ['crm'] }]) {
      const problems = await problemsOf(registry.add(tenantAdmin('A'), tenantEntry(fields)));
      expect(problems).not.toBe('accepted');
    }
    expect(
      await problemsOf(registry.add(tenantAdmin('A'), tenantEntry({ discovery: undefined, jwksUri: `${WIP}/k` }))),
    ).toEqual(["a tenant administrator's entry takes its keys by discovery: true only"]);
  });

  it("refuses scopes outside the tenant's scopes, and any scope without scopesFor or allowedScopes", async () => {
    const withScopesFor = await harness({
      options: { admins: [], scopesFor: (tenant) => (tenant === 'A' ? ['a'] : []) },
    });
    expect(await problemsOf(withScopesFor.registry.add(tenantAdmin('A'), tenantEntry({ scopes: ['b'] })))).toEqual([
      "scopes outside this tenant's scopes: b",
    ]);
    await expect(withScopesFor.registry.add(tenantAdmin('A'), tenantEntry({ scopes: ['a'] }))).resolves.toBeDefined();

    const withNeither = await harness({ allowedScopes: undefined });
    expect(await problemsOf(withNeither.registry.add(admin(), adminEntry({ scopes: ['a'] })))).toEqual([
      'scopes cannot be set: neither registry.scopesFor nor allowedScopes names the scopes of this tenant',
    ]);
  });

  it('refuses rules on nickname, and rule scopes outside the entry scopes', async () => {
    const { registry } = await harness();
    const problems = await problemsOf(
      registry.add(
        admin(),
        adminEntry({
          scopes: ['tickets:read'],
          rules: [
            { claim: 'nickname', in: ['bot'], scopes: ['tickets:read'] },
            { claim: 'workspace', in: ['w1'], scopes: ['tickets:write'] },
          ],
        }),
      ),
    );

    expect(problems).toEqual([
      "rules[0].claim 'nickname' cannot tell entries apart",
      "rules[1] scope 'tickets:write' is not in the entry's scopes",
    ]);
  });

  it('refuses an update of issuer, match, tenant or id', async () => {
    const { registry } = await harness();
    await registry.add(admin(), adminEntry({ match: { claim: 'workspace', value: 'w1' } }));

    for (const patch of [
      { issuer: 'https://other.example.com' },
      { match: { claim: 'workspace', value: 'w2' } },
      { tenant: 'B' },
      { id: 'other' },
    ]) {
      const field = Object.keys(patch)[0];
      expect(await problemsOf(registry.update(admin(), 'acme', patch))).toEqual([
        `${field} cannot change: remove the entry and add one with a new id`,
      ]);
    }
  });

  it('never adds a removed id again, nor a static one', async () => {
    const { registry, store } = await harness({
      staticEntries: [{ profile: 'wag', id: 'static', issuer: 'https://static.example.com', jwks: { keys: [] } }],
    });
    await registry.add(admin(), adminEntry());
    await registry.remove(admin(), 'acme');

    await expect(registry.add(admin(), adminEntry())).rejects.toThrow('was removed and cannot be used again');
    await expect(registry.add(admin(), adminEntry({ id: 'static' }))).rejects.toBeInstanceOf(RegistryConflictError);
    await store.set(`${WAG_ENTRY_BINDING_KEY_PREFIX}bound`, '[]');
    await expect(registry.add(admin(), adminEntry({ id: 'bound' }))).rejects.toBeInstanceOf(RegistryConflictError);
  });

  it('answers an overlap with the text of any other validation failure', async () => {
    const { registry } = await harness();
    await registry.add(admin(), adminEntry());
    let overlap: unknown;
    try {
      await registry.add(admin(), adminEntry({ id: 'acme-2' }));
    } catch (error) {
      overlap = error;
    }
    let invalid: unknown;
    try {
      await registry.add(admin(), adminEntry({ id: 'acme-3', accessTokenTtlSeconds: 86400 }));
    } catch (error) {
      invalid = error;
    }

    expect(overlap).toBeInstanceOf(RegistryValidationError);
    expect((overlap as Error).message).toBe(WAG_REGISTRY_INVALID_ENTRY_MESSAGE);
    expect((overlap as Error).message).toBe((invalid as Error).message);
    expect((overlap as RegistryValidationError).problems).toEqual([]);
  });

  it('lists the entries a caller may see by id, a page at a time', async () => {
    const { registry } = await harness();
    for (const id of ['c', 'a', 'b']) {
      await registry.add(admin(), adminEntry({ id, issuer: `https://${id}.example.com` }));
    }

    const first = await registry.list(admin(), { limit: 2 });
    expect(first.entries.map((entry) => entry.id)).toEqual(['a', 'b']);
    const second = await registry.list(admin(), { limit: 2, cursor: first.cursor });
    expect(second.entries.map((entry) => entry.id)).toEqual(['c']);
    expect(second.cursor).toBeUndefined();
  });
});

describe('WagRegistry concurrent writes', () => {
  async function racingAdds(stores: [StorageAdapter, StorageAdapter]): Promise<PromiseSettledResult<unknown>[]> {
    const first = await harness({}, stores[0]);
    const second = await harness({}, stores[1]);
    return Promise.allSettled([
      first.registry.add(admin(), adminEntry({ id: 'one' })),
      second.registry.add(admin(), adminEntry({ id: 'two' })),
    ]);
  }

  it('lets exactly one of two overlapping adds through on memory', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();

    const results = await racingAdds([store, store]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: expect.any(RegistryValidationError),
    });
  });

  it('lets exactly one of two overlapping adds through on SQLite, from two connections', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wag-registry-'));
    const path = join(dir, 'tokens.db');
    const first = new SqliteStorageAdapter({ path });
    const second = new SqliteStorageAdapter({ path });
    await first.connect();
    await second.connect();
    try {
      const results = await racingAdds([first, second]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    } finally {
      await first.disconnect();
      await second.disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('WagRegistry records', () => {
  async function storedRaw(store: StorageAdapter): Promise<string> {
    return (await store.get(wagRegistryIssuerKey(WIP))) ?? '';
  }

  it('refuses a record with a higher schemaVersion', async () => {
    const { registry, store, errors } = await harness();
    const key = wagRegistryIssuerKey(WIP);
    const record = { schemaVersion: WAG_REGISTRY_SCHEMA_VERSION + 1, issuer: WIP, revision: 1, entries: [] };
    await store.set(key, sealWagRegistryValue(key, record, MAC_KEY));

    expect(await registry.entriesFor(WIP)).toEqual([]);
    expect(errors.join('\n')).toContain('newer_schema');
    await expect(registry.add(admin(), adminEntry())).rejects.toBeInstanceOf(RegistryConflictError);
  });

  it('does not use a record written without a valid MAC, nor one with a byte of tenant flipped', async () => {
    const { registry, store, errors } = await harness();
    await registry.add(admin(), adminEntry({ tenant: 'acme' }));
    expect(await registry.entriesFor(WIP)).toHaveLength(1);
    const raw = await storedRaw(store);

    const flipped = raw.replace('\\"tenant\\":\\"acme\\"', '\\"tenant\\":\\"acmf\\"');
    expect(flipped).not.toBe(raw);
    await store.set(wagRegistryIssuerKey(WIP), flipped);
    expect(await registry.entriesFor(WIP)).toEqual([]);

    const unsealed = JSON.stringify({ body: JSON.parse(raw).body, mac: 'AAAA' });
    await store.set(wagRegistryIssuerKey(WIP), unsealed);
    expect(await registry.entriesFor(WIP)).toEqual([]);
    expect(errors.filter((message) => message.includes('bad_mac'))).toHaveLength(2);
  });

  it('does not use a record sealed under another JWT_SECRET', async () => {
    const { registry, store } = await harness();
    await registry.add(admin(), adminEntry());
    const other = await harness({ macKey: wagRegistryMacKey(new TextEncoder().encode('another-secret')) }, store);

    expect(await other.registry.entriesFor(WIP)).toEqual([]);
  });

  it('reads the record again on every request, or after maxStalenessSeconds', async () => {
    let now = 1_000_000;
    const { registry, store } = await harness({ now: () => now, options: { admins: [], maxStalenessSeconds: 10 } });
    const get = jest.spyOn(store, 'get');
    await registry.entriesFor(WIP);
    await registry.entriesFor(WIP);
    expect(get).toHaveBeenCalledTimes(1);
    now += 10_000;
    await registry.entriesFor(WIP);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('tells listeners which entries changed, so their keys are dropped', async () => {
    const { registry } = await harness();
    const changed: string[][] = [];
    registry.onEntriesChanged((ids) => changed.push([...ids]));
    await registry.add(admin(), adminEntry());
    await registry.entriesFor(WIP);
    await registry.disable(admin(), 'acme');
    await registry.entriesFor(WIP);

    expect(changed).toEqual([['acme']]);
    expect(await registry.isLive('acme', WIP)).toBe(false);
  });
});

describe('WagRegistry startup', () => {
  it('disables a stored entry that overlaps a static one, naming both', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    const before = await harness({}, store);
    await before.registry.add(admin(), adminEntry({ id: 'stored' }));
    const staticEntries: AssertionGrantEntry[] = [
      { profile: 'wag', id: 'deployed', issuer: WIP, jwks: { keys: [publicJwk] } },
    ];
    const after = await harness({ staticEntries }, store);

    expect(await after.registry.disableOverlapsWithStatic()).toEqual(['stored']);
    expect(after.errors.join('\n')).toContain(
      "WAG registry entry 'stored' overlaps the auth.assertionGrants entry 'deployed'",
    );
    expect(after.audits).toMatchObject([{ action: 'overlap-disable', actor: 'server', entry: 'stored' }]);
    expect(await after.registry.isLive('stored', WIP)).toBe(false);
    expect(await after.registry.isLive('deployed', WIP)).toBe(true);
  });
});

describe('WagRegistry rules and policy', () => {
  it('takes the first rule that matches, and none when no rule matches', () => {
    const rules = [
      { claim: 'workspace', in: ['w1'], scopes: ['a'] },
      { claim: 'workspace', in: ['w1', 'w2'], scopes: ['b'] },
    ];

    expect(wagRegistryRuleScopes(rules, { workspace: 'w1' })).toEqual(['a']);
    expect(wagRegistryRuleScopes(rules, { workspace: 'w2' })).toEqual(['b']);
    expect(wagRegistryRuleScopes(rules, { workspace: 'w3' })).toEqual([]);
    expect(wagRegistryRuleScopes(rules, { workspace: ['w1'] })).toEqual([]);
  });

  it('intersects the rules with registry.policy, which may deny', async () => {
    const stored = { id: 'acme', rules: [{ claim: 'workspace', in: ['w1'], scopes: ['a', 'b'] }] } as WagStoredEntry;
    const context = {
      claims: { workspace: 'w1' },
      entry: { id: 'acme', issuer: WIP },
      requestedScopes: [],
      resource: AS,
    };

    expect(await wagStoredEntryPolicy(stored, () => ['b', 'c'])?.(context)).toEqual(['b']);
    expect(await wagStoredEntryPolicy(stored, () => false)?.(context)).toBe(false);
    expect(await wagStoredEntryPolicy(stored, undefined)?.(context)).toEqual(['a', 'b']);
    await expect(wagStoredEntryPolicy(stored, () => ({}) as never)?.(context)).rejects.toThrow('registry.policy');
    expect(wagStoredEntryPolicy({ id: 'x' } as WagStoredEntry, undefined)).toBeUndefined();
  });
});

describe('WagRegistry pending entries', () => {
  const NOW_MS = 1_800_000_000_000;
  const NOW = NOW_MS / 1000;
  const JWKS_URI = 'https://wip.example.com/jwks';
  let fetched: string[];

  function discoveryDeps() {
    fetched = [];
    const [openIdUrl] = wagDiscoveryUrls(WIP);
    const routes: Record<string, unknown> = {
      [openIdUrl as string]: { issuer: WIP, jwks_uri: JWKS_URI },
      [JWKS_URI]: { keys: [publicJwk] },
    };
    return {
      now: () => NOW_MS,
      resolveHost: async () => ({ allowed: true, reason: '', addresses: [{ address: '93.184.216.34', family: 4 }] }),
      fetchFor: () => async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        fetched.push(url);
        const body = routes[url];
        if (body === undefined) return new Response('not found', { status: 404 });
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    };
  }

  const grant = (claims: Record<string, unknown> = {}) =>
    new SignJWT({ iss: WIP, sub: 'agent-1', aud: AS, jti: `jti-${Math.random()}`, iat: NOW, exp: NOW + 60, ...claims })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1', typ: 'oauth-wag+jwt' })
      .sign(signingKey);

  async function refusal(verifier: WagVerifier, assertion: string): Promise<string | undefined> {
    try {
      await verifier.verify({ assertion, audience: AS });
      return undefined;
    } catch (error) {
      return error instanceof WagError ? error.reason : String(error);
    }
  }

  it('activates on a grant carrying the activation value under the discovered keys, then requires it', async () => {
    const { registry, audits } = await harness({ now: () => NOW_MS });
    const first = await registry.add(
      tenantAdmin('A'),
      tenantEntry({ id: 'first', match: { claim: 'workspace', value: 'w1' } }),
    );
    const verifier = new WagVerifier({ issuers: [], registry }, discoveryDeps());

    expect(await refusal(verifier, await grant({ workspace: 'w1' }))).toBe('entry_pending');
    expect(await refusal(verifier, await grant({ workspace: 'w1', aud_tenant: 'guess' }))).toBe('entry_pending');
    // Pending entries do not block each other, so a grant that matches both is ambiguous
    const second = await registry.add(
      tenantAdmin('A'),
      tenantEntry({ id: 'second', match: { claim: 'workspace', value: 'w1' } }),
    );
    expect(await refusal(verifier, await grant({ workspace: 'w1', aud_tenant: first.activationValue }))).toBe(
      'ambiguous_entry',
    );

    await registry.remove(tenantAdmin('A'), 'second');
    const activated = await verifier.verify({
      assertion: await grant({ workspace: 'w1', aud_tenant: first.activationValue }),
      audience: AS,
    });
    expect(activated.entry.id).toBe('first');
    expect(fetched).toEqual([wagDiscoveryUrls(WIP)[0], JWKS_URI]);
    expect(audits.at(-1)).toMatchObject({ action: 'activate', actor: 'wag:first:agent-1' });
    expect(await registry.get(admin(), 'first')).toMatchObject({ status: 'active', requiresActivationAudTenant: true });

    expect(await refusal(verifier, await grant({ workspace: 'w1' }))).toBe('wrong_aud_tenant');
    expect(
      await refusal(verifier, await grant({ workspace: 'w1', aud_tenant: first.activationValue })),
    ).toBeUndefined();
    expect(second.activationValue).not.toBe(first.activationValue);
  });

  it('keeps a second pending entry for the same issuer pending once the first is active', async () => {
    const { registry, errors } = await harness({ now: () => NOW_MS });
    const first = await registry.add(
      tenantAdmin('A'),
      tenantEntry({ id: 'first', match: { claim: 'workspace', value: 'w1' } }),
    );
    const second = await registry.add(
      tenantAdmin('B'),
      tenantEntry({ id: 'second', match: { claim: 'team', value: 't1' } }),
    );
    const verifier = new WagVerifier({ issuers: [], registry }, discoveryDeps());

    await verifier.verify({
      assertion: await grant({ workspace: 'w1', aud_tenant: first.activationValue }),
      audience: AS,
    });
    expect(await refusal(verifier, await grant({ team: 't1', aud_tenant: second.activationValue }))).toBe(
      'entry_pending',
    );
    expect(errors.join('\n')).toContain("WAG registry entry 'second' stays pending");
    expect(await registry.get(admin(), 'second')).toMatchObject({ status: 'pending' });
  });

  it('refuses a disabled entry before any fetch', async () => {
    const { registry } = await harness({ now: () => NOW_MS });
    await registry.add(admin(), adminEntry({ jwks: undefined, discovery: true }));
    await registry.disable(admin(), 'acme');
    const verifier = new WagVerifier({ issuers: [], registry }, discoveryDeps());

    expect(await refusal(verifier, await grant())).toBe('entry_disabled');
    expect(fetched).toEqual([]);
  });
});
