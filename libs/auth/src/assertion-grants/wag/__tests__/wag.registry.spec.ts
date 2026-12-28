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
  RegistryUnreadableError,
  RegistryValidationError,
  WAG_REGISTRY_INVALID_ENTRY_MESSAGE,
} from '../wag.registry.errors';
import {
  openWagRegistryIdRecord,
  openWagRegistryRecord,
  resealWagRegistryValue,
  sealWagRegistryValue,
  WAG_REGISTRY_SCHEMA_VERSION,
  wagRegistryIdKey,
  wagRegistryIssuerKey,
  wagRegistryMacKey,
} from '../wag.registry.record';
import { wagRegistryRuleScopes, wagStoredEntryPolicy } from '../wag.registry.rules';
import type {
  WagRegistryActor,
  WagRegistryAuditRecord,
  WagRegistryOptions,
  WagStoredEntry,
} from '../wag.registry.types';
import { WAG_ENTRY_BINDING_KEY_PREFIX } from '../wag.store';
import type { WagGrantEntry } from '../wag.types';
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
  warnings: string[];
}

async function harness(overrides: Partial<WagRegistryDeps> = {}, store?: StorageAdapter): Promise<Harness> {
  const storage = store ?? new MemoryStorageAdapter();
  if (!store) await storage.connect();
  const audits: WagRegistryAuditRecord[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const registry = new WagRegistry({
    store: storage,
    macKey: MAC_KEY,
    options: { admins: { roles: { any: ['registry-admin'] } } },
    staticEntries: [],
    allowedScopes: ['tickets:read', 'tickets:write'],
    maxAccessTokenTtlSeconds: 3600,
    audit: (record) => audits.push(record),
    logger: {
      debug: () => {},
      info: () => {},
      warn: (message: string) => warnings.push(message),
      error: (message: string) => errors.push(message),
    },
    production: false,
    ...overrides,
  });
  return { registry, store: storage, audits, errors, warnings };
}

const forAdministratorsOnly = (field: string) =>
  `only a registry administrator makes this change of ${field} in an active entry. ` +
  'Disable the entry, change it and have it approved again';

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

  it("stores an audTenants entry of the caller's tenant without a tenant, and shows it to that tenant only", async () => {
    const { registry } = await harness();

    const { entry } = await registry.add(tenantAdmin('A'), tenantEntry({ audTenants: { 'acme-prod': 'A' } }));

    expect(entry.tenant).toBeUndefined();
    expect(await registry.get(tenantAdmin('A'), 'acme')).toMatchObject({ audTenants: { 'acme-prod': 'A' } });
    expect(await registry.get(tenantAdmin('B'), 'acme')).toBeUndefined();
  });

  it('refuses a tenant that auth.tenant does not read back from the tokens', async () => {
    const { registry } = await harness({ tenantReadsBack: (tenant) => tenant === 'A' });

    expect(await problemsOf(registry.add(admin(), adminEntry({ tenant: 'B' })))).toEqual([
      "auth.tenant does not read the tenant 'B' back from the tokens of this entry",
    ]);
    expect(await problemsOf(registry.add(admin(), adminEntry({ tenant: 'A' })))).toBe('accepted');
  });

  it('updates an entry whose stored tenant is no longer read back, and refuses a tenant the patch adds', async () => {
    let readable = ['A'];
    const { registry } = await harness({ tenantReadsBack: (tenant) => readable.includes(tenant) });
    await registry.add(admin(), adminEntry({ audTenants: { 'acme-prod': 'A' } }));
    readable = [];

    expect(await problemsOf(registry.update(admin(), 'acme', { scopes: ['tickets:read'] }))).toBe('accepted');
    const addsTenant = { audTenants: { 'acme-prod': 'A', 'acme-stage': 'B' } };
    expect(await problemsOf(registry.update(admin(), 'acme', addsTenant))).toEqual([
      "auth.tenant does not read the tenant 'B' back from the tokens of this entry",
    ]);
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

  it('holds an audTenants entry to the scopes of its tenant, when it is added and when it is updated', async () => {
    const { registry } = await harness({
      options: { admins: [], scopesFor: (tenant) => (tenant === 'A' ? ['a', 'b'] : []) },
    });
    await registry.add(tenantAdmin('A'), tenantEntry({ audTenants: { 'acme-prod': 'A' }, scopes: ['a'] }));

    expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', { maxAgents: 5 }))).toBe('accepted');
    expect(await problemsOf(registry.update(admin(), 'acme', { scopes: ['a', 'b'] }))).toBe('accepted');
    expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', { scopes: ['c'] }))).toEqual([
      "scopes outside this tenant's scopes: c",
    ]);
  });

  it('holds an entry of several tenants to the scopes they share', async () => {
    const scopes: Record<string, string[]> = { A: ['a', 'shared'], B: ['b', 'shared'] };
    const { registry } = await harness({
      options: { admins: [], scopesFor: async (tenant) => scopes[tenant ?? ''] ?? [] },
    });
    const both = { audTenants: { 'acme-prod': 'A', 'acme-stage': 'B' } };

    expect(await problemsOf(registry.add(admin(), adminEntry({ ...both, scopes: ['a', 'shared'] })))).toEqual([
      "scopes outside this tenant's scopes: a",
    ]);
    expect(await problemsOf(registry.add(admin(), adminEntry({ ...both, scopes: ['shared'] })))).toBe('accepted');
    expect(
      await problemsOf(registry.update(admin(), 'acme', { audTenants: { 'acme-prod': 'A' }, scopes: ['a', 'shared'] })),
    ).toBe('accepted');
  });

  it('takes no scopes for an entry of several tenants while one of them has none named', async () => {
    const { registry } = await harness({
      allowedScopes: undefined,
      options: { admins: [], scopesFor: (tenant) => (tenant === 'A' ? ['a'] : undefined) },
    });
    const both = { audTenants: { 'acme-prod': 'A', 'acme-stage': 'B' } };
    const unnamed = [
      'scopes cannot be set: neither registry.scopesFor nor allowedScopes names the scopes of this tenant',
    ];

    expect(await problemsOf(registry.add(admin(), adminEntry({ ...both, scopes: ['a'] })))).toEqual(unnamed);
    expect(await problemsOf(registry.add(admin(), adminEntry(both)))).toBe('accepted');
    expect(await problemsOf(registry.update(admin(), 'acme', { scopes: ['a'] }))).toEqual(unnamed);
    expect(
      await problemsOf(registry.update(admin(), 'acme', { audTenants: { 'acme-prod': 'A' }, scopes: ['a'] })),
    ).toBe('accepted');
  });

  it('takes only a list of strings or undefined from scopesFor, for a write and for a token', async () => {
    let answer: unknown = ['tickets:read'];
    const options = { admins: [], scopesFor: () => answer } as unknown as WagRegistryOptions;
    const { registry } = await harness({ options });
    await registry.add(admin(), adminEntry());
    const [entry] = await registry.entriesFor(WIP);
    const context = { claims: {}, entry: { id: 'acme', issuer: WIP }, requestedScopes: [], resource: AS };
    const wrongAnswer = 'registry.scopesFor must return string[] or undefined';

    for (answer of [null, 'tickets:read']) {
      expect(await problemsOf(registry.update(admin(), 'acme', { maxAgents: 5 }))).toBe(`TypeError: ${wrongAnswer}`);
      await expect(Promise.resolve(entry.policy?.(context))).rejects.toThrow(wrongAnswer);
    }
    answer = undefined;
    expect(await problemsOf(registry.update(admin(), 'acme', { maxAgents: 5 }))).toBe('accepted');
    await expect(Promise.resolve(entry.policy?.(context))).resolves.toBeUndefined();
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

  it('keeps audTenants when a patch holds it as undefined, and clears another field that does', async () => {
    const { registry } = await harness();
    await registry.add(admin(), adminEntry({ audTenants: { 'acme-prod': 'A' }, maxAgents: 5 }));

    const updated = await registry.update(admin(), 'acme', { audTenants: undefined, maxAgents: undefined });

    expect(updated).toMatchObject({ audTenants: { 'acme-prod': 'A' }, version: 2 });
    expect(updated).not.toHaveProperty('maxAgents');
  });

  it('takes a scope a tenant admin adds to an active entry only once it is disabled, and approved again', async () => {
    const { registry } = await harness();
    const both = { scopes: ['tickets:read', 'tickets:write'] };
    await registry.add(tenantAdmin('A'), tenantEntry({ scopes: ['tickets:read'] }));
    await registry.approve(admin(), 'acme');

    expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', both))).toEqual([
      forAdministratorsOnly('scopes'),
    ]);
    expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', { scopes: [] }))).toBe('accepted');
    await registry.disable(tenantAdmin('A'), 'acme');
    expect(await registry.update(tenantAdmin('A'), 'acme', both)).toMatchObject({ ...both, status: 'disabled' });
    expect(await registry.approve(admin(), 'acme')).toMatchObject({ ...both, status: 'active' });
    expect(await problemsOf(registry.update(admin(), 'acme', { scopes: ['tickets:write'] }))).toBe('accepted');
  });

  describe('for the rules of an active entry', () => {
    const scopes = ['tickets:read', 'tickets:write'];
    const support = { claim: 'team', in: ['support', 'sales'], scopes: ['tickets:read'] };
    const operators = { claim: 'tier', in: ['operator'], scopes };
    const rules = [support, operators];

    async function activeEntry(fields: Record<string, unknown> = { rules }): Promise<WagRegistry> {
      const { registry } = await harness();
      await registry.add(tenantAdmin('A'), tenantEntry({ scopes, ...fields }));
      await registry.approve(admin(), 'acme');
      return registry;
    }

    it.each([
      ['a scope added to a rule', [{ ...support, scopes }, operators]],
      ['a value added to a rule', [{ ...support, in: ['support', 'sales', 'success'] }, operators]],
      ['a value taken out of a rule', [{ ...support, in: ['sales'] }, operators]],
      ['another claim in a rule', [{ ...support, claim: 'department' }, operators]],
      ['a rule added', [...rules, { claim: 'team', in: ['success'], scopes }]],
      ['a rule taken out', [operators]],
      ['another order', [operators, support]],
      ['an empty list', []],
      ['no rules', undefined],
    ])('takes %s from a registry admin only', async (_change, changed) => {
      const registry = await activeEntry();

      expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', { rules: changed }))).toEqual([
        forAdministratorsOnly('rules'),
      ]);
      expect(await registry.get(admin(), 'acme')).toMatchObject({ rules, status: 'active', version: 2 });
      expect(await problemsOf(registry.update(admin(), 'acme', { rules: changed }))).toBe('accepted');
    });

    it.each([
      ['rules', rules],
      ['an empty list', []],
    ])('takes %s from a tenant admin where the entry has no rules, and then keeps them', async (_first, first) => {
      const registry = await activeEntry({});

      expect(await registry.update(tenantAdmin('A'), 'acme', { rules: first })).toMatchObject({ rules: first });
      expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', { rules: undefined }))).toEqual([
        forAdministratorsOnly('rules'),
      ]);
    });

    it('lets a tenant admin take a scope out of them, and send them unchanged with another field', async () => {
      const registry = await activeEntry();
      const readOnly = [support, { ...operators, scopes: ['tickets:read'] }];

      expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', { rules, maxAgents: 5 }))).toBe('accepted');
      expect(
        await registry.update(tenantAdmin('A'), 'acme', { scopes: ['tickets:read'], rules: readOnly }),
      ).toMatchObject({ rules: readOnly, status: 'active' });
    });

    it('takes any valid rules from a tenant admin while the entry is pending or disabled', async () => {
      const { registry } = await harness();
      const changed = [operators];
      await registry.add(tenantAdmin('A'), tenantEntry({ scopes, rules }));

      expect(await registry.update(tenantAdmin('A'), 'acme', { rules: changed })).toMatchObject({ status: 'pending' });
      await registry.approve(admin(), 'acme');
      await registry.disable(tenantAdmin('A'), 'acme');
      expect(await registry.update(tenantAdmin('A'), 'acme', { rules })).toMatchObject({ rules, status: 'disabled' });
      expect(await registry.approve(admin(), 'acme')).toMatchObject({ rules, status: 'active' });
    });
  });

  describe('for the keys, algorithms, resources and limits of an active entry', () => {
    const DOCS = `${AS}/docs`;
    const TICKETS = `${AS}/tickets`;
    const limited = {
      algorithms: ['ES256', 'ES384'],
      resources: [DOCS, TICKETS],
      maxAgents: 5,
      rateLimit: { maxRequests: 10, windowMs: 60_000 },
    };

    async function activeEntry(fields: Record<string, unknown>): Promise<WagRegistry> {
      const { registry } = await harness();
      await registry.add(admin(), tenantEntry({ tenant: 'A', ...fields }));
      return registry;
    }

    it.each([
      ['another resource', { resources: [DOCS, `${AS}/admin`] }],
      ['no resources', { resources: undefined }],
      ['more agents', { maxAgents: 6 }],
      ['no maxAgents', { maxAgents: undefined }],
      ['more requests', { rateLimit: { maxRequests: 11, windowMs: 60_000 } }],
      ['a shorter window', { rateLimit: { maxRequests: 10, windowMs: 1_000 } }],
      ['a longer window', { rateLimit: { maxRequests: 10, windowMs: 120_000 } }],
      ['no rateLimit', { rateLimit: undefined }],
      ['another algorithm', { algorithms: ['ES256', 'PS256'] }],
      ['the default algorithms', { algorithms: undefined }],
    ])('takes %s from a registry admin only', async (_change, patch) => {
      const registry = await activeEntry(limited);

      expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', patch))).toEqual(
        Object.keys(patch).map(forAdministratorsOnly),
      );
      expect(await registry.get(admin(), 'acme')).toMatchObject({ ...limited, status: 'active', version: 1 });
      expect(await problemsOf(registry.update(admin(), 'acme', patch))).toBe('accepted');
    });

    it.each([
      ['fewer resources', limited, { resources: [DOCS] }],
      ['an empty list of resources', limited, { resources: [] }],
      ['fewer agents', limited, { maxAgents: 4 }],
      ['fewer requests in the same window', limited, { rateLimit: { maxRequests: 9, windowMs: 60_000 } }],
      ['the default window left out', limited, { rateLimit: { maxRequests: 10 } }],
      [
        'the default window written out',
        { rateLimit: { maxRequests: 10 } },
        { rateLimit: { maxRequests: 9, windowMs: 60_000 } },
      ],
      ['fewer algorithms', limited, { algorithms: ['ES384'] }],
      ['fewer than the default algorithms', {}, { algorithms: ['ES256'] }],
      [
        'the default algorithms, where they are fewer',
        { algorithms: ['ES256', 'RS256', 'PS256'] },
        { algorithms: undefined },
      ],
      ['the first resources and limits', {}, { ...limited, algorithms: undefined }],
      ['the same values', limited, { ...limited, discovery: true }],
      ['longer lifetimes', limited, { accessTokenTtlSeconds: 3600, maxAssertionLifetimeSeconds: 300 }],
    ])('takes %s from a tenant admin', async (_change, fields, patch) => {
      const registry = await activeEntry(fields);
      const before = await registry.get(admin(), 'acme');

      const updated = await registry.update(tenantAdmin('A'), 'acme', patch);

      expect(updated).toEqual({ ...before, ...patch, version: 2, updatedAt: expect.any(String) });
    });

    it.each([
      ['jwks', { jwks: { keys: [{ kty: 'EC', crv: 'P-256', x: 'x', y: 'y' }] } }],
      ['jwksUri', { jwksUri: `${WIP}/keys` }],
    ])('takes other keys for a pinned %s from a registry admin only', async (field, pinned) => {
      const registry = await activeEntry({ discovery: undefined, ...pinned });
      const byDiscovery = { [field]: undefined, discovery: true };

      expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', byDiscovery))).toEqual([
        forAdministratorsOnly(field),
        forAdministratorsOnly('discovery'),
      ]);
      expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', { maxAgents: 5 }))).toEqual([
        "a tenant administrator's entry takes its keys by discovery: true only",
      ]);
      expect(await registry.get(admin(), 'acme')).toMatchObject({ ...pinned, status: 'active', version: 1 });
      expect(await problemsOf(registry.update(admin(), 'acme', byDiscovery))).toBe('accepted');
    });

    it('takes no algorithm beyond the default ones from a tenant admin where the entry names none', async () => {
      const registry = await activeEntry({});

      expect(await problemsOf(registry.update(tenantAdmin('A'), 'acme', { algorithms: ['ES256', 'ES384'] }))).toEqual([
        forAdministratorsOnly('algorithms'),
      ]);
    });

    it('takes wider limits and discovery from a tenant admin while the entry is disabled, for a new approval', async () => {
      const registry = await activeEntry({ ...limited, discovery: undefined, jwksUri: `${WIP}/keys` });
      const wider = { discovery: true, maxAgents: 50, rateLimit: { maxRequests: 100 }, resources: [`${AS}/admin`] };
      await registry.disable(tenantAdmin('A'), 'acme');

      const updated = await registry.update(tenantAdmin('A'), 'acme', { ...wider, jwksUri: undefined });

      expect(updated).toMatchObject({ ...wider, status: 'disabled' });
      expect(await registry.approve(admin(), 'acme')).toMatchObject({ ...wider, status: 'active' });
    });

    it('takes wider limits from a tenant admin while the entry is pending', async () => {
      const { registry } = await harness();
      await registry.add(tenantAdmin('A'), tenantEntry(limited));

      expect(await registry.update(tenantAdmin('A'), 'acme', { maxAgents: 50, rateLimit: undefined })).toMatchObject({
        maxAgents: 50,
        status: 'pending',
      });
    });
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

describe('WagRegistry confirmations', () => {
  it('names each write, and the version it changes, in what the person confirms', async () => {
    const writeKeys: string[] = [];
    const recording = admin({
      confirm: async (_prompt, writeKey) => {
        writeKeys.push(writeKey);
        return true;
      },
    });
    const { registry } = await harness();
    await registry.add(recording, adminEntry());
    await registry.disable(recording, 'acme');
    await registry.approve(recording, 'acme');
    await registry.disable(recording, 'acme');

    expect(new Set(writeKeys).size).toBe(4);
  });

  it('approves only the version the caller names, and names the version it approves in the prompt', async () => {
    const { registry } = await harness();
    const prompts: string[] = [];
    const recording = admin({
      confirm: async (prompt) => {
        prompts.push(prompt);
        return true;
      },
    });
    await registry.add(tenantAdmin('A'), tenantEntry());
    const read = await registry.get(recording, 'acme');
    await registry.update(tenantAdmin('A'), 'acme', { maxAgents: 50 });

    await expect(registry.approve(recording, 'acme', { version: read?.version })).rejects.toEqual(
      new RegistryConflictError("registry entry 'acme' is at version 2, not 1; read the entry and try again"),
    );
    expect(await registry.get(recording, 'acme')).toMatchObject({ status: 'pending', version: 2 });
    expect(prompts).toEqual([]);
    expect(await registry.approve(recording, 'acme', { version: 2 })).toMatchObject({ status: 'active', version: 3 });
    await registry.disable(admin(), 'acme');
    await registry.approve(recording, 'acme', { version: undefined });
    expect(prompts).toEqual([
      "Approve version 2 of registry entry 'acme', so it issues tokens?",
      "Approve version 4 of registry entry 'acme', so it issues tokens?",
    ]);
  });

  it('refuses an approval when the entry changed while it was confirmed, with or without a named version', async () => {
    const { registry } = await harness();
    await registry.add(tenantAdmin('A'), tenantEntry());
    const changedMeanwhile = admin({
      confirm: async () => {
        await registry.update(tenantAdmin('A'), 'acme', { maxAgents: 50 });
        return true;
      },
    });

    for (const [options, asked] of [
      [{ version: 1 }, 1],
      [{}, 2],
    ] as const) {
      await expect(registry.approve(changedMeanwhile, 'acme', options)).rejects.toEqual(
        new RegistryConflictError(
          `registry entry 'acme' is at version ${asked + 1}, not ${asked}; read the entry and try again`,
        ),
      );
    }
    expect(await registry.get(admin(), 'acme')).toMatchObject({ status: 'pending', version: 3 });
  });

  it.each([
    ['version must be an integer', { version: '1' }],
    ['version must be an integer', { version: 1.5 }],
    ['version must be an integer', { version: null }],
    ['the options must be an object', 1],
    ['the options must be an object', null],
  ])('answers %s, and approves nothing, for the options %j', async (problem, options) => {
    const { registry } = await harness();
    await registry.add(tenantAdmin('A'), tenantEntry());

    expect(await problemsOf(registry.approve(admin(), 'acme', options as never))).toEqual([problem]);
    expect(await registry.get(admin(), 'acme')).toMatchObject({ status: 'pending', version: 1 });
  });

  it('refuses a confirmed change or approval when the entry changed before it was written', async () => {
    const { registry } = await harness();
    await registry.add(admin(), adminEntry());
    const racingScopes = admin({
      confirm: async () => {
        await registry.update(admin(), 'acme', { scopes: ['tickets:read'] });
        return true;
      },
    });

    await expect(registry.update(racingScopes, 'acme', { maxAgents: 2 })).rejects.toThrow(
      'changed while the write was confirmed',
    );
    await registry.disable(admin(), 'acme');
    await expect(registry.approve(racingScopes, 'acme')).rejects.toThrow('read the entry and try again');
    expect(await registry.get(admin(), 'acme')).toMatchObject({ status: 'disabled', scopes: ['tickets:read'] });
    expect(await registry.get(admin(), 'acme')).not.toHaveProperty('maxAgents');
  });

  it('holds a change confirmed while the entry was disabled to an approval given meanwhile', async () => {
    const { registry } = await harness();
    await registry.add(admin(), tenantEntry({ tenant: 'A', maxAgents: 5 }));
    await registry.disable(tenantAdmin('A'), 'acme');
    const approvedMeanwhile = tenantAdmin('A', {
      confirm: async () => {
        await registry.approve(admin(), 'acme');
        return true;
      },
    });

    expect(await problemsOf(registry.update(approvedMeanwhile, 'acme', { maxAgents: 50 }))).toEqual([
      forAdministratorsOnly('maxAgents'),
    ]);
    expect(await registry.get(admin(), 'acme')).toMatchObject({ status: 'active', maxAgents: 5 });
  });

  it('carries out a confirmed disable, and a change of other fields, when a status change raced it', async () => {
    const { registry } = await harness();
    await registry.add(admin(), adminEntry());
    const updatingFirst = admin({
      confirm: async () => {
        await registry.update(admin(), 'acme', { scopes: ['tickets:read'] });
        return true;
      },
    });
    const disablingFirst = admin({
      confirm: async () => {
        await registry.disable(admin(), 'acme');
        return true;
      },
    });

    await expect(registry.disable(updatingFirst, 'acme')).resolves.toMatchObject({ status: 'disabled' });
    await registry.approve(admin(), 'acme');
    await expect(registry.update(disablingFirst, 'acme', { maxAgents: 2 })).resolves.toMatchObject({
      status: 'disabled',
      maxAgents: 2,
    });
  });

  it('keeps a committed write and its id when the audit sink fails', async () => {
    const { registry, errors } = await harness({
      audit: () => {
        throw new Error('audit sink offline');
      },
    });

    await expect(registry.add(admin(), adminEntry())).resolves.toMatchObject({ entry: { id: 'acme' } });

    expect(await registry.get(admin(), 'acme')).toMatchObject({ id: 'acme' });
    expect(errors).toContain('The audit record of a committed WAG registry write was not written: audit sink offline');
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

describe('WagRegistry id claims an interrupted add left', () => {
  const ONE_HOUR = 60 * 60_000;

  /** A store that stops answering writes after the id claim, as a process that dies between the claim and the write. */
  function droppingAfterClaim(store: StorageAdapter): StorageAdapter {
    const dropped = () => Promise.reject(new Error('the process stopped'));
    return new Proxy(store, {
      get(target, property) {
        if (property === 'setIfAbsent') {
          return (key: string, value: string) =>
            key === wagRegistryIdKey('acme') ? target.setIfAbsent?.(key, value) : dropped();
        }
        if (property === 'setIfEquals' || property === 'deleteIfEquals' || property === 'set') return dropped;
        const member: unknown = Reflect.get(target, property, target);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  }

  async function interruptedAdd(store: StorageAdapter, claimedAt: number): Promise<void> {
    const crashed = await harness({ now: () => claimedAt }, droppingAfterClaim(store));
    await expect(crashed.registry.add(admin(), adminEntry())).rejects.toThrow('the process stopped');
  }

  it('keeps the id within the grace period, then lets a later add take it', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    const claimedAt = Date.parse('2026-12-18T00:00:00.000Z');
    await interruptedAdd(store, claimedAt);

    const early = await harness({ now: () => claimedAt + ONE_HOUR - 1 }, store);
    await expect(early.registry.add(admin(), adminEntry())).rejects.toThrow("registry entry id 'acme' is taken");

    const later = await harness({ now: () => claimedAt + ONE_HOUR }, store);
    await expect(later.registry.add(admin(), adminEntry())).resolves.toMatchObject({ entry: { id: 'acme' } });
    expect(later.warnings).toContain("Released the id claim of 'acme' that an interrupted add left without an entry");
    expect(await later.registry.get(admin(), 'acme')).toMatchObject({ id: 'acme', status: 'active' });
  });

  it('never releases the claim of an entry that was written, however old', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    const claimedAt = Date.parse('2026-12-18T00:00:00.000Z');
    const first = await harness({ now: () => claimedAt }, store);
    await first.registry.add(admin(), adminEntry());

    const later = await harness({ now: () => claimedAt + 24 * ONE_HOUR }, store);
    await expect(later.registry.add(admin(), adminEntry({ issuer: 'https://other.example.com' }))).rejects.toThrow(
      "registry entry id 'acme' is taken",
    );
  });

  /** `store` failing the tombstone write, as a process that stops between the issuer write and the tombstone. */
  function droppingTombstone(store: StorageAdapter): StorageAdapter {
    const isTombstone = (key: string, value: string) => {
      const opened = openWagRegistryIdRecord(key, value, [MAC_KEY]);
      return !('problem' in opened) && opened.value.removed;
    };
    return new Proxy(store, {
      get(target, property) {
        if (property === 'setIfEquals') {
          return (key: string, expected: string, value: string) =>
            isTombstone(key, value)
              ? Promise.reject(new Error('the process stopped'))
              : target.setIfEquals?.(key, expected, value);
        }
        const member: unknown = Reflect.get(target, property, target);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  }

  it('keeps the id of an entry whose removal stopped before its tombstone, however old its claim', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    const claimedAt = Date.parse('2026-12-18T00:00:00.000Z');
    await (await harness({ now: () => claimedAt }, store)).registry.add(admin(), adminEntry());
    // The claim an add left when it stopped after its issuer write
    const key = wagRegistryIdKey('acme');
    const claim = { schemaVersion: WAG_REGISTRY_SCHEMA_VERSION, id: 'acme', issuer: WIP, removed: false, nonce: 'n' };
    await store.set(key, sealWagRegistryValue(key, { ...claim, claimedAt }, MAC_KEY));

    const remover = await harness({ now: () => claimedAt + 2 * ONE_HOUR }, droppingTombstone(store));
    await expect(remover.registry.remove(admin(), 'acme')).rejects.toThrow('the process stopped');

    const later = await harness({ now: () => claimedAt + 24 * ONE_HOUR }, store);
    await expect(later.registry.add(admin(), adminEntry({ issuer: 'https://other.example.com' }))).rejects.toThrow(
      "registry entry id 'acme' is taken",
    );
    expect(later.warnings.join('\n')).not.toContain('Released the id claim');
  });

  it('refuses an add that waited past the grace while a later add took its id, and writes nothing', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    const claimedAt = Date.parse('2026-12-18T00:00:00.000Z');
    let now = claimedAt;
    let asked!: () => void;
    let answer!: (confirmed: boolean) => void;
    const confirmAsked = new Promise<void>((resolve) => (asked = resolve));
    const slowConfirm = async () => {
      asked();
      return new Promise<boolean>((resolve) => (answer = resolve));
    };
    const slow = await harness({ now: () => now }, store);
    const stalled = slow.registry.add(admin({ confirm: slowConfirm }), adminEntry());
    await confirmAsked;

    now = claimedAt + ONE_HOUR;
    const other = await harness({ now: () => now }, store);
    await other.registry.add(admin(), adminEntry({ issuer: 'https://other.example.com' }));
    answer(true);

    await expect(stalled).rejects.toThrow("registry entry id 'acme' is taken");
    expect(await store.get(wagRegistryIssuerKey(WIP))).toBeNull();
    expect(await other.registry.get(admin(), 'acme')).toMatchObject({ issuer: 'https://other.example.com' });
  });

  it('refuses to remove the id of an add still waiting for its confirmation, which then completes', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    let asked!: () => void;
    let answer!: (confirmed: boolean) => void;
    const confirmAsked = new Promise<void>((resolve) => (asked = resolve));
    const slowConfirm = async () => {
      asked();
      return new Promise<boolean>((resolve) => (answer = resolve));
    };
    const { registry } = await harness({}, store);
    const adding = registry.add(admin({ confirm: slowConfirm }), adminEntry());
    await confirmAsked;

    await expect(registry.remove(admin(), 'acme')).rejects.toThrow("no registry entry 'acme'");
    answer(true);

    await expect(adding).resolves.toMatchObject({ entry: { id: 'acme' } });
    expect(await registry.get(admin(), 'acme')).toMatchObject({ id: 'acme' });
  });

  it('never tombstones an id another issuer claimed while the removal ran', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    const { registry } = await harness({}, store);
    await registry.add(admin(), adminEntry());
    const key = wagRegistryIdKey('acme');
    const otherClaim = sealWagRegistryValue(
      key,
      {
        schemaVersion: WAG_REGISTRY_SCHEMA_VERSION,
        id: 'acme',
        issuer: 'https://other.example.com',
        removed: false,
        nonce: 'o',
      },
      MAC_KEY,
    );
    // Another issuer's claim lands right after the removal's issuer write
    const racing = new Proxy(store, {
      get(target, property) {
        if (property === 'setIfEquals') {
          return async (k: string, expected: string, value: string) => {
            const written = await target.setIfEquals?.(k, expected, value);
            if (written && k === wagRegistryIssuerKey(WIP)) await target.set(key, otherClaim);
            return written;
          };
        }
        const member: unknown = Reflect.get(target, property, target);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    const remover = await harness({}, racing);

    await remover.registry.remove(admin(), 'acme');

    expect(await store.get(key)).toBe(otherClaim);
    expect(remover.errors).toContain(
      "The id of removed WAG registry entry 'acme' was not tombstoned: another claim holds it",
    );
  });

  it('never releases a claim written without its time', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    const key = wagRegistryIdKey('acme');
    const claim = { schemaVersion: WAG_REGISTRY_SCHEMA_VERSION, id: 'acme', issuer: WIP, removed: false, nonce: 'n' };
    await store.set(key, sealWagRegistryValue(key, claim, MAC_KEY));

    const later = await harness({ now: () => Date.now() + 24 * ONE_HOUR }, store);
    await expect(later.registry.add(admin(), adminEntry())).rejects.toThrow("registry entry id 'acme' is taken");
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

    await expect(registry.entriesFor(WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
    expect(errors.join('\n')).toContain('newer_schema');
    await expect(registry.add(admin(), adminEntry())).rejects.toBeInstanceOf(RegistryUnreadableError);
  });

  it('does not use a record written without a valid MAC, nor one with a byte of tenant flipped', async () => {
    const { registry, store, errors } = await harness();
    await registry.add(admin(), adminEntry({ tenant: 'acme' }));
    expect(await registry.entriesFor(WIP)).toHaveLength(1);
    const raw = await storedRaw(store);

    const flipped = raw.replace('\\"tenant\\":\\"acme\\"', '\\"tenant\\":\\"acmf\\"');
    expect(flipped).not.toBe(raw);
    await store.set(wagRegistryIssuerKey(WIP), flipped);
    await expect(registry.entriesFor(WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);

    const unsealed = JSON.stringify({ body: JSON.parse(raw).body, mac: 'AAAA' });
    await store.set(wagRegistryIssuerKey(WIP), unsealed);
    await expect(registry.entriesFor(WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
    expect(errors.filter((message) => message.includes('bad_mac'))).toHaveLength(2);
  });

  it('does not use a record sealed under another JWT_SECRET', async () => {
    const { registry, store } = await harness();
    await registry.add(admin(), adminEntry());
    const other = await harness({ macKey: wagRegistryMacKey(new TextEncoder().encode('another-secret')) }, store);

    await expect(other.registry.entriesFor(WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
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

  it('reads the record again after a read that overlapped a write of this instance', async () => {
    const before = await harness({ macKey: PREVIOUS_MAC_KEY });
    await before.registry.add(admin(), adminEntry());
    const rotated = await harness(
      { previousMacKeys: [PREVIOUS_MAC_KEY], options: { admins: [], maxStalenessSeconds: 60 } },
      before.store,
    );
    const resealed = before.store.setIfEquals?.bind(before.store);
    let disabledDuringRead = false;
    jest.spyOn(before.store, 'setIfEquals').mockImplementation(async (key, expected, value, options) => {
      if (!disabledDuringRead && key === wagRegistryIssuerKey(WIP)) {
        disabledDuringRead = true;
        await rotated.registry.disable(admin(), 'acme');
        return false;
      }
      return (resealed as NonNullable<typeof resealed>)(key, expected, value, options);
    });

    await rotated.registry.entriesFor(WIP);

    expect(await rotated.registry.isLive('acme', WIP)).toBe(false);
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

const OTHER_WIP = 'https://other-wip.example.com';
const PREVIOUS_MAC_KEY = wagRegistryMacKey(new TextEncoder().encode('the-previous-jwt-secret-of-thirty-two-bytes'));

function revisionOf(raw: string | null, macKey = MAC_KEY): number | undefined {
  const opened = openWagRegistryRecord(wagRegistryIssuerKey(WIP), raw ?? '', macKey);
  return 'value' in opened ? opened.value.revision : undefined;
}

describe('WagRegistry revisions', () => {
  it('refuses a record older than one it read, as unknown, and keeps reading other issuers', async () => {
    const { registry, store, errors } = await harness();
    await registry.add(admin(), adminEntry());
    await registry.add(admin(), adminEntry({ id: 'other', issuer: OTHER_WIP }));
    const active = await store.get(wagRegistryIssuerKey(WIP));
    await registry.disable(admin(), 'acme');
    expect(await registry.isLive('acme', WIP)).toBe(false);

    await store.set(wagRegistryIssuerKey(WIP), active ?? '');

    await expect(registry.entriesFor(WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
    await expect(registry.isLive('acme', WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
    expect(errors).toEqual([
      `The WAG registry record of issuer '${WIP}' was not used (rollback): it holds revision 1, below revision 2 this ` +
        'instance read or wrote; its entries are unknown, and token requests for them fail. Restart the instances ' +
        'after restoring or flushing the token storage',
    ]);
    expect(await registry.isLive('other', OTHER_WIP)).toBe(true);
    await expect(registry.approve(admin(), 'acme')).rejects.toBeInstanceOf(RegistryUnreadableError);
  });

  it('refuses the record it held before its own write when that record is put back', async () => {
    const { registry, store } = await harness();
    await registry.add(admin(), adminEntry());
    expect(await registry.entriesFor(WIP)).toHaveLength(1);
    const active = await store.get(wagRegistryIssuerKey(WIP));
    await registry.disable(admin(), 'acme');

    await store.set(wagRegistryIssuerKey(WIP), active ?? '');

    await expect(registry.entriesFor(WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
  });

  it('never refuses its own writes or those of another instance', async () => {
    const store = new MemoryStorageAdapter();
    await store.connect();
    const first = await harness({}, store);
    const second = await harness({}, store);
    await first.registry.add(admin(), adminEntry());
    expect(await second.registry.isLive('acme', WIP)).toBe(true);
    await first.registry.disable(admin(), 'acme');
    expect(await second.registry.isLive('acme', WIP)).toBe(false);
    await second.registry.approve(admin(), 'acme');

    expect(await first.registry.isLive('acme', WIP)).toBe(true);
    expect(revisionOf(await store.get(wagRegistryIssuerKey(WIP)))).toBe(3);
    expect([...first.errors, ...second.errors]).toEqual([]);
  });

  it('reads a missing record as no entries, writes above the revision it saw, and still refuses an older one', async () => {
    const { registry, store, warnings } = await harness();
    await registry.add(admin(), adminEntry());
    const first = await store.get(wagRegistryIssuerKey(WIP));
    await registry.disable(admin(), 'acme');
    expect(await registry.entriesFor(WIP)).toHaveLength(1);

    await store.delete(wagRegistryIssuerKey(WIP));
    expect(await registry.entriesFor(WIP)).toEqual([]);
    expect(await registry.entriesFor(WIP)).toEqual([]);
    expect(warnings.filter((message) => message.includes('is missing after this instance read or wrote'))).toEqual([
      `The WAG registry record ${wagRegistryIssuerKey(WIP)} is missing after this instance read or wrote revision 2: ` +
        'its issuer has no stored entries until it is written again',
    ]);

    await registry.add(admin(), adminEntry({ id: 'acme-2' }));
    expect(revisionOf(await store.get(wagRegistryIssuerKey(WIP)))).toBe(3);
    expect(await registry.isLive('acme-2', WIP)).toBe(true);

    await store.set(wagRegistryIssuerKey(WIP), first ?? '');
    await expect(registry.entriesFor(WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
  });
});

describe('WagRegistry previous secrets', () => {
  async function addedWithPreviousSecret(): Promise<StorageAdapter> {
    const before = await harness({ macKey: PREVIOUS_MAC_KEY });
    await before.registry.add(admin(), adminEntry());
    return before.store;
  }

  it('opens a value with the current key or a previous one, and seals it again with the same body', () => {
    const key = wagRegistryIssuerKey(WIP);
    const record = { schemaVersion: WAG_REGISTRY_SCHEMA_VERSION, issuer: WIP, revision: 4, entries: [] };
    const sealed = sealWagRegistryValue(key, record, PREVIOUS_MAC_KEY);

    expect(openWagRegistryRecord(key, sealed, [MAC_KEY, PREVIOUS_MAC_KEY])).toEqual({
      value: record,
      sealedWithPreviousKey: true,
    });
    expect(openWagRegistryRecord(key, sealed, MAC_KEY)).toEqual({ problem: 'bad_mac' });
    const resealed = resealWagRegistryValue(key, sealed, MAC_KEY) ?? '';
    expect(JSON.parse(resealed).body).toBe(JSON.parse(sealed).body);
    expect(openWagRegistryRecord(key, resealed, [MAC_KEY, PREVIOUS_MAC_KEY])).toEqual({
      value: record,
      sealedWithPreviousKey: false,
    });
    expect(resealWagRegistryValue(key, 'not json', MAC_KEY)).toBeUndefined();
  });

  it('reads a record and id claim sealed with a previous secret, seals both again, and warns once', async () => {
    const store = await addedWithPreviousSecret();
    const before = await store.get(wagRegistryIssuerKey(WIP));
    const rotated = await harness({ previousMacKeys: [PREVIOUS_MAC_KEY] }, store);

    expect(await rotated.registry.entriesFor(WIP)).toHaveLength(1);
    expect(await rotated.registry.isLive('acme', WIP)).toBe(true);

    const after = await store.get(wagRegistryIssuerKey(WIP));
    expect(JSON.parse(after ?? '').body).toBe(JSON.parse(before ?? '').body);
    expect(revisionOf(after)).toBe(1);
    const idKey = wagRegistryIdKey('acme');
    expect(openWagRegistryIdRecord(idKey, (await store.get(idKey)) ?? '', MAC_KEY)).toMatchObject({
      value: { id: 'acme', issuer: WIP },
    });
    expect(rotated.warnings).toEqual([
      `The WAG registry record of issuer '${WIP}' was sealed with one of registry.previousSecrets; it is sealed again ` +
        'with JWT_SECRET',
    ]);
    const current = await harness({}, store);
    expect(await current.registry.get(admin(), 'acme')).toMatchObject({ id: 'acme', status: 'active' });
  });

  it('seals a record and its id claims again on its next write', async () => {
    const store = await addedWithPreviousSecret();
    const rotated = await harness({ previousMacKeys: [PREVIOUS_MAC_KEY] }, store);

    await rotated.registry.disable(admin(), 'acme');

    expect(revisionOf(await store.get(wagRegistryIssuerKey(WIP)))).toBe(2);
    const idKey = wagRegistryIdKey('acme');
    expect(openWagRegistryIdRecord(idKey, (await store.get(idKey)) ?? '', MAC_KEY)).toMatchObject({
      value: { id: 'acme' },
    });
    const current = await harness({}, store);
    expect(await current.registry.isLive('acme', WIP)).toBe(false);
    expect(await current.registry.get(admin(), 'acme')).toMatchObject({ status: 'disabled' });
  });

  it('keeps reading when sealing again loses a race or fails', async () => {
    const store = await addedWithPreviousSecret();
    const rotated = await harness({ previousMacKeys: [PREVIOUS_MAC_KEY] }, store);
    jest.spyOn(store, 'setIfEquals').mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('connection reset'));

    expect(await rotated.registry.entriesFor(WIP)).toHaveLength(1);

    expect(revisionOf(await store.get(wagRegistryIssuerKey(WIP)))).toBeUndefined();
    expect(rotated.warnings).toContain(
      'A WAG registry value was not sealed again with the current secret: connection reset',
    );
    expect(rotated.errors).toEqual([]);
  });

  it('seals every record and its id claims again at startup', async () => {
    const before = await harness({ macKey: PREVIOUS_MAC_KEY });
    await before.registry.add(admin(), adminEntry());
    await before.registry.add(admin(), adminEntry({ id: 'other', issuer: OTHER_WIP }));
    const rotated = await harness({ previousMacKeys: [PREVIOUS_MAC_KEY] }, before.store);

    expect(await rotated.registry.disableOverlapsWithStatic()).toEqual([]);

    const current = await harness({}, before.store);
    expect(await current.registry.isLive('acme', WIP)).toBe(true);
    expect(await current.registry.isLive('other', OTHER_WIP)).toBe(true);
    expect((await current.registry.list(admin())).entries.map((entry) => entry.id)).toEqual(['acme', 'other']);
    expect(current.errors).toEqual([]);
  });
});

describe('WagRegistry rotation sweep', () => {
  it('seals id records again even when their issuer record already uses the current secret', async () => {
    const before = await harness({ macKey: PREVIOUS_MAC_KEY });
    await before.registry.add(admin(), adminEntry());
    const issuerKey = wagRegistryIssuerKey(WIP);
    await before.store.set(
      issuerKey,
      resealWagRegistryValue(issuerKey, (await before.store.get(issuerKey)) ?? '', MAC_KEY) ?? '',
    );
    const rotated = await harness({ previousMacKeys: [PREVIOUS_MAC_KEY] }, before.store);

    await rotated.registry.disableOverlapsWithStatic();
    expect(await rotated.registry.resealWithCurrentSecret()).toBe(0);

    const current = await harness({}, before.store);
    expect(await current.registry.get(admin(), 'acme')).toMatchObject({ id: 'acme' });
  });

  it('counts the values it could not seal again, and seals nothing without previous secrets', async () => {
    const before = await harness({ macKey: PREVIOUS_MAC_KEY });
    await before.registry.add(admin(), adminEntry());
    const rotated = await harness({ previousMacKeys: [PREVIOUS_MAC_KEY] }, before.store);
    jest.spyOn(before.store, 'setIfEquals').mockRejectedValue(new Error('connection reset'));

    expect(await rotated.registry.resealWithCurrentSecret()).toBe(2);
    expect(await (await harness({}, before.store)).registry.resealWithCurrentSecret()).toBe(0);
  });

  it('names the stored ids a static entry would take, removed ones included', async () => {
    const { registry } = await harness();
    await registry.add(admin(), adminEntry());
    await registry.add(admin(), adminEntry({ id: 'gone', issuer: OTHER_WIP }));
    await registry.remove(admin(), 'gone');

    expect(await registry.storedIdsAmong(['acme', 'gone', 'fresh'])).toEqual(['acme', 'gone']);
  });
});

describe('WagRegistry unreadable records', () => {
  it('answers a record that fails its checks as unknown, not as no entries, and logs it once', async () => {
    const { registry, store, errors } = await harness();
    await registry.add(admin(), adminEntry());
    await registry.add(admin(), adminEntry({ id: 'other', issuer: OTHER_WIP }));
    await store.set(wagRegistryIssuerKey(WIP), '{"body":"{}","mac":"AAAA"}');

    await expect(registry.entriesFor(WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
    await expect(registry.isLive('acme', WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
    expect(errors).toEqual([
      `The WAG registry record ${wagRegistryIssuerKey(WIP)} was not used (bad_mac): its entries are unknown, and ` +
        'token requests for them fail',
    ]);
    expect(await registry.isLive('other', OTHER_WIP)).toBe(true);
    expect(await registry.entriesFor('https://unknown.example.com')).toEqual([]);
  });

  it('keeps an unreadable record unknown within maxStalenessSeconds', async () => {
    const { registry, store } = await harness({ options: { admins: [], maxStalenessSeconds: 10 } });
    await store.set(wagRegistryIssuerKey(WIP), 'not json');

    await expect(registry.entriesFor(WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
    await expect(registry.entriesFor(WIP)).rejects.toBeInstanceOf(RegistryUnreadableError);
  });

  it('leaves it out of the list with a log, refuses get with an error, and refuses writes', async () => {
    const { registry, store, errors } = await harness();
    await registry.add(admin(), adminEntry());
    await registry.add(admin(), adminEntry({ id: 'other', issuer: OTHER_WIP }));
    await store.set(wagRegistryIssuerKey(WIP), 'not json');

    expect((await registry.list(admin())).entries.map((entry) => entry.id)).toEqual(['other']);
    expect(errors).toContain(
      `The WAG registry record ${wagRegistryIssuerKey(WIP)} was not used (malformed): its entries are left out of the list`,
    );
    await expect(registry.get(admin(), 'acme')).rejects.toBeInstanceOf(RegistryUnreadableError);
    await expect(registry.update(admin(), 'acme', { scopes: [] })).rejects.toBeInstanceOf(RegistryUnreadableError);
    await expect(registry.disable(admin(), 'acme')).rejects.toBeInstanceOf(RegistryUnreadableError);
    expect(await registry.disableOverlapsWithStatic()).toEqual([]);
  });

  it('lets the verifier fail with the error, never answering the grant as untrusted', async () => {
    const { registry, store } = await harness();
    await store.set(wagRegistryIssuerKey(WIP), 'not json');
    const verifier = new WagVerifier({ issuers: [], registry });
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({ iss: WIP, sub: 'agent-7', aud: AS, jti: 'j1', iat: now, exp: now + 60 })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1', typ: 'oauth-wag+jwt' })
      .sign(signingKey);

    await expect(verifier.verify({ assertion, audience: AS })).rejects.toBeInstanceOf(RegistryUnreadableError);
  });

  it("redeems a static entry's grant when its issuer's record cannot be read, and fails closed for stored ones", async () => {
    const staticEntry: WagGrantEntry = {
      profile: 'wag',
      id: 'deployed',
      issuer: WIP,
      jwks: { keys: [publicJwk] },
      match: { claim: 'workspace', value: 'static' },
    } as WagGrantEntry;
    const { registry, store } = await harness({ staticEntries: [staticEntry] });
    await registry.add(admin(), adminEntry({ id: 'stored', match: { claim: 'workspace', value: 'stored' } }));
    await store.set(wagRegistryIssuerKey(WIP), 'not json');
    const verifier = new WagVerifier({ issuers: [staticEntry], registry });
    const grantFor = async (workspace: string) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({
        iss: WIP,
        sub: 'agent-7',
        aud: AS,
        jti: `j-${workspace}`,
        iat: now,
        exp: now + 60,
        workspace,
      })
        .setProtectedHeader({ alg: 'ES256', kid: 'k1', typ: 'oauth-wag+jwt' })
        .sign(signingKey);
    };

    const redeemed = await verifier.verify({ assertion: await grantFor('static'), audience: AS });
    expect(redeemed.entry.id).toBe('deployed');
    await expect(verifier.verify({ assertion: await grantFor('stored'), audience: AS })).rejects.toBeInstanceOf(
      RegistryUnreadableError,
    );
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

  it("intersects them with the scopes given for the token's tenant", async () => {
    const context = { claims: {}, entry: { id: 'acme', issuer: WIP, tenant: 'A' }, requestedScopes: [], resource: AS };
    const stored = { id: 'acme', issuer: WIP, scopes: ['a', 'b', 'c'] } as unknown as WagStoredEntry;
    const tenantScopes = jest.fn(async (tenant?: string) => (tenant === 'A' ? ['a', 'b'] : undefined));

    await expect(wagStoredEntryPolicy(stored, undefined, tenantScopes)?.(context)).resolves.toEqual(['a', 'b']);
    await expect(wagStoredEntryPolicy(stored, () => ['b', 'c'], tenantScopes)?.(context)).resolves.toEqual(['b']);
    await expect(
      wagStoredEntryPolicy(stored, undefined, tenantScopes)?.({ ...context, entry: { id: 'acme', issuer: WIP } }),
    ).resolves.toBeUndefined();
    expect(tenantScopes.mock.calls).toEqual([['A'], ['A'], [undefined]]);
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

  it('names a grant carrying the activation value under the discovered keys, activates on request, then requires it', async () => {
    const { registry, audits } = await harness({ now: () => NOW_MS });
    const first = await registry.add(
      tenantAdmin('A'),
      tenantEntry({ id: 'first', match: { claim: 'workspace', value: 'w1' } }),
    );
    const verifier = new WagVerifier({ issuers: [], registry }, discoveryDeps());

    expect(await refusal(verifier, await grant({ workspace: 'w1' }))).toBe('entry_pending');
    expect(await refusal(verifier, await grant({ workspace: 'w1', aud_tenant: 'guess' }))).toBe('entry_pending');
    // A grant carrying one pending entry's activation value reaches that entry, not another pending one it matches
    const second = await registry.add(
      tenantAdmin('A'),
      tenantEntry({ id: 'second', match: { claim: 'workspace', value: 'w1' } }),
    );
    const verified = await verifier.verify({
      assertion: await grant({ workspace: 'w1', aud_tenant: first.activationValue }),
      audience: AS,
    });
    expect(verified).toMatchObject({ entry: { id: 'first' }, activates: true });
    expect(fetched).toEqual([wagDiscoveryUrls(WIP)[0], JWKS_URI]);
    expect(await registry.get(admin(), 'first')).toMatchObject({ status: 'pending' });

    expect(await registry.activate(verified.entry, 'agent-1')).toBe(true);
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

    const firstGrant = await verifier.verify({
      assertion: await grant({ workspace: 'w1', aud_tenant: first.activationValue }),
      audience: AS,
    });
    expect(await registry.activate(firstGrant.entry, 'agent-1')).toBe(true);
    const secondGrant = await verifier.verify({
      assertion: await grant({ team: 't1', aud_tenant: second.activationValue }),
      audience: AS,
    });
    expect(secondGrant.activates).toBe(true);
    expect(await registry.activate(secondGrant.entry, 'agent-1')).toBe(false);
    expect(errors.join('\n')).toContain("WAG registry entry 'second' stays pending");
    expect(await registry.get(admin(), 'second')).toMatchObject({ status: 'pending' });
  });

  it('resolves an approved entry before an overlapping pending one', async () => {
    const { registry } = await harness({ now: () => NOW_MS });
    await registry.add(tenantAdmin('A'), tenantEntry({ id: 'first', match: { claim: 'workspace', value: 'w1' } }));
    await registry.add(tenantAdmin('A'), tenantEntry({ id: 'second', match: { claim: 'workspace', value: 'w1' } }));
    await registry.approve(admin(), 'first');
    const verifier = new WagVerifier({ issuers: [], registry }, discoveryDeps());

    const verified = await verifier.verify({ assertion: await grant({ workspace: 'w1' }), audience: AS });
    expect(verified.entry.id).toBe('first');
    expect(verified.activates).toBeUndefined();
  });

  it('refuses a grant whose entry was disabled while its keys were fetched', async () => {
    const { registry } = await harness({ now: () => NOW_MS });
    await registry.add(admin(), adminEntry({ jwks: undefined, discovery: true }));
    const deps = discoveryDeps();
    const fetchKeys = deps.fetchFor();
    const verifier = new WagVerifier(
      { issuers: [], registry },
      {
        ...deps,
        fetchFor: () => async (input: string | URL | Request) => {
          if (String(input) === JWKS_URI) await registry.disable(admin(), 'acme');
          return fetchKeys(input);
        },
      },
    );

    expect(await refusal(verifier, await grant())).toBe('entry_disabled');
  });

  it('activates only the version a grant verified under, and throws when the record cannot be read', async () => {
    const { registry, store } = await harness({ now: () => NOW_MS });
    await registry.add(tenantAdmin('A'), tenantEntry());
    const [verifiedVersion] = await registry.entriesFor(WIP);
    await registry.update(tenantAdmin('A'), 'acme', { scopes: ['tickets:read'] });
    expect(await registry.activate(verifiedVersion as WagGrantEntry, 'agent-1')).toBe(false);

    const [current] = await registry.entriesFor(WIP);
    await store.set(wagRegistryIssuerKey(WIP), 'not json');
    await expect(registry.activate(current as WagGrantEntry, 'agent-1')).rejects.toBeInstanceOf(
      RegistryUnreadableError,
    );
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
