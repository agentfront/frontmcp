import { MemoryStorageAdapter, StorageNotSupportedError } from '@frontmcp/utils';

import { WAG_GENERIC_ERROR_DESCRIPTION, wagErrorResponse, type WagEndpointRefusal } from '../wag.messages';
import {
  parseWagScope,
  wagAccessTokenClaims,
  wagGrantedScopes,
  wagGrantScope,
  wagLogValue,
  wagReplayKey,
  wagReplayTtlSeconds,
  wagTokenSubject,
} from '../wag.redemption';
import { admitWagAgent, bindWagEntry, checkWagEntryBinding, claimWagKey, type WagStore } from '../wag.store';

async function memoryStore(): Promise<MemoryStorageAdapter> {
  const store = new MemoryStorageAdapter();
  await store.connect();
  return store;
}

describe('wagTokenSubject and wagReplayKey', () => {
  it('puts the entry id before the grant sub', () => {
    expect(wagTokenSubject('acme-agents', 'agent-7')).toBe('wag:acme-agents:agent-7');
  });

  it('keys a jti by entry and sha256 in base64url, never the raw value', () => {
    const key = wagReplayKey('acme-agents', 'jti-with-secret-shape');
    expect(key).toMatch(/^wag-jti:[a-z0-9-]{1,64}:[A-Za-z0-9_-]{43}$/);
    expect(key).not.toContain('jti-with-secret-shape');
    expect(wagReplayKey('other', 'jti-with-secret-shape')).not.toBe(key);
  });
});

describe('wagReplayTtlSeconds', () => {
  it('keeps the record until at least exp plus the tolerance', () => {
    const now = 1_000_000;
    const exp = now + 5;
    expect(wagReplayTtlSeconds(exp, now)).toBeGreaterThanOrEqual(exp + 30 - now);
  });

  it('keeps it at least 1 s', () => {
    expect(wagReplayTtlSeconds(100, 1_000_000)).toBe(1);
  });
});

describe('parseWagScope', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    ['   ', undefined],
    ['a b', ['a', 'b']],
    ['a a', ['a']],
    ['a  b', ['a', 'b']],
  ])('reads %j as %j', (value, expected) => {
    expect(parseWagScope(value)).toEqual(expected);
  });

  it('drops tokens outside the RFC 6749 scope-token syntax', () => {
    expect(parseWagScope('read "quoted" back\\slash café write')).toEqual(['read', 'write']);
  });
});

describe('wagGrantScope', () => {
  it('reads an absent or empty claim as no limit, and a string as its tokens', () => {
    expect(wagGrantScope({})).toEqual({});
    expect(wagGrantScope({ scope: '' })).toEqual({ scopes: undefined });
    expect(wagGrantScope({ scope: 'read read write' })).toEqual({ scopes: ['read', 'write'] });
  });

  it.each([[['read']], [{ read: true }], [42], [null], [true]])('refuses a scope claim of %j', (claim) => {
    expect(wagGrantScope({ scope: claim })).toEqual({ refusal: 'invalid_claim' });
  });
});

describe('wagGrantedScopes', () => {
  const requests: Array<[string, string[] | undefined]> = [
    ['absent', parseWagScope(undefined)],
    ['empty', parseWagScope('')],
    ['a b', parseWagScope('a b')],
    ['a a', parseWagScope('a a')],
  ];
  const grants: Array<[string, string[] | undefined]> = [
    ['absent', undefined],
    ['a', ['a']],
  ];
  const entries: Array<[string, string[] | undefined]> = [
    ['none', undefined],
    ['a, b', ['a', 'b']],
  ];
  const alloweds: Array<[string, string[] | undefined]> = [
    ['unset', undefined],
    ['b only', ['b']],
  ];
  const table = requests.flatMap(([request, requested]) =>
    grants.flatMap(([grant, grantScopes]) =>
      entries.flatMap(([entry, entryScopes]) =>
        alloweds.map(([allowed, allowedScopes]) => ({
          name: `request ${request}, grant ${grant}, entry ${entry}, allowedScopes ${allowed}`,
          requested,
          grantScopes,
          entryScopes,
          allowedScopes,
        })),
      ),
    ),
  );

  it.each(table)('$name', ({ requested, grantScopes, entryScopes, allowedScopes }) => {
    const granted = wagGrantedScopes({
      requested,
      grant: grantScopes,
      entry: entryScopes,
      allowed: allowedScopes,
    });
    const expected = (entryScopes ?? []).filter(
      (scope) =>
        (requested === undefined || requested.includes(scope)) &&
        (grantScopes === undefined || grantScopes.includes(scope)) &&
        (allowedScopes === undefined || allowedScopes.includes(scope)),
    );
    expect(granted).toEqual(expected);
  });

  it('gives the empty set when grant a meets request b', () => {
    expect(wagGrantedScopes({ requested: ['b'], grant: ['a'], entry: ['a', 'b'] })).toEqual([]);
  });

  it('never grants offline_access', () => {
    expect(wagGrantedScopes({ requested: ['offline_access', 'a'], entry: ['offline_access', 'a'] })).toEqual(['a']);
  });

  it('narrows by the policy result and by allowedScopes patterns', () => {
    expect(
      wagGrantedScopes({ entry: ['chat.read', 'chat.write', 'admin'], allowed: ['chat.*'], policy: ['chat.read'] }),
    ).toEqual(['chat.read']);
  });
});

describe('wagAccessTokenClaims', () => {
  const input = {
    issuer: 'https://mcp.example.com',
    audience: 'https://mcp.example.com/mcp',
    entry: { id: 'acme-agents', issuer: 'https://wip.example.com' },
    grantSubject: 'agent-7',
    scopes: ['a', 'b'],
    issuedAt: 1000,
    ttlSeconds: 300,
    jti: 'token-1',
  };

  it('builds exactly the allowlisted claims on a null-prototype object', () => {
    const claims = wagAccessTokenClaims(input);
    expect(Object.getPrototypeOf(claims)).toBeNull();
    expect(Object.keys(claims).sort()).toEqual(['aud', 'exp', 'gty', 'iat', 'iss', 'jti', 'scope', 'sub', 'wag']);
    expect({ ...claims }).toEqual({
      iss: 'https://mcp.example.com',
      sub: 'wag:acme-agents:agent-7',
      aud: 'https://mcp.example.com/mcp',
      iat: 1000,
      exp: 1300,
      jti: 'token-1',
      scope: 'a b',
      gty: 'urn:ietf:params:oauth:grant-profile:wag',
      wag: expect.objectContaining({ iss: 'https://wip.example.com', sub: 'agent-7', entry: 'acme-agents' }),
    });
    expect(Object.keys(claims['wag'] as object).sort()).toEqual(['entry', 'iss', 'sub']);
  });

  it('adds the tenant, cnf, issuing server and authorized_apps only when given', () => {
    const claims = wagAccessTokenClaims({
      ...input,
      tenant: { claim: 'org_id', value: 'acme' },
      dpopJkt: 'thumbprint',
      issuingServer: { frontmcp_server: 'chat' },
      authorizedApps: [],
    });
    expect(claims['org_id']).toBe('acme');
    expect({ ...(claims['cnf'] as object) }).toEqual({ jkt: 'thumbprint' });
    expect(claims['frontmcp_server']).toBe('chat');
    expect(claims['authorized_apps']).toEqual([]);
  });

  it('never lets the tenant claim replace a claim the token uses', () => {
    const claims = wagAccessTokenClaims({ ...input, tenant: { claim: 'sub', value: 'acme' } });
    expect(claims['sub']).toBe('wag:acme-agents:agent-7');
  });
});

describe('wagLogValue', () => {
  it('escapes control characters', () => {
    expect(wagLogValue('https://evil\n.example')).toBe('https://evil\\n.example');
  });

  it('cuts at 256 characters', () => {
    const value = wagLogValue('x'.repeat(1000));
    expect(value).toBe(`${'x'.repeat(256)}...`);
  });
});

describe('wagErrorResponse', () => {
  const reasons: WagEndpointRefusal[] = [
    'malformed',
    'wrong_type',
    'alg_not_allowed',
    'untrusted_issuer',
    'ambiguous_entry',
    'entry_disabled',
    'entry_pending',
    'invalid_signature',
    'key_fetch_failed',
    'wrong_audience',
    'expired',
    'not_yet_valid',
    'iat_in_future',
    'lifetime_exceeded',
    'missing_claim',
    'invalid_claim',
    'wrong_aud_tenant',
    'denied_by_policy',
    'policy_failed',
    'replayed',
    'agent_limit',
    'rate_limited',
    'replay_store_failed',
    'proof_required',
    'proof_mismatch',
    'unknown_host',
    'resource_missing',
    'resource_repeated',
    'resource_invalid',
    'resource_mismatch',
    'resource_not_listed',
    'invalid_client',
  ];

  it('answers each reason from the fixed catalogue', () => {
    const answers = Object.fromEntries(
      reasons.map((reason) => [reason, wagErrorResponse(reason, { errorUri: 'https://docs.example.com/wag' })]),
    );
    expect(answers).toMatchSnapshot();
  });

  it('names who must act in every invalid_grant description', () => {
    for (const reason of reasons) {
      const { body } = wagErrorResponse(reason);
      if (body.error !== 'invalid_grant') continue;
      expect(body.error_description).toMatch(/the platform must|an administrator of this server must/);
    }
  });

  it('answers every invalid_grant reason with one body in generic mode', () => {
    const bodies = new Set(
      reasons
        .map((reason) => wagErrorResponse(reason, { genericErrors: true }))
        .filter((response) => response.body.error === 'invalid_grant')
        .map((response) => JSON.stringify(response.body)),
    );
    expect([...bodies]).toEqual([
      JSON.stringify({ error: 'invalid_grant', error_description: WAG_GENERIC_ERROR_DESCRIPTION }),
    ]);
  });

  it('answers 429 and 503 with Retry-After', () => {
    expect(wagErrorResponse('rate_limited', { retryAfterSeconds: 12 })).toMatchObject({
      status: 429,
      retryAfterSeconds: 12,
    });
    expect(wagErrorResponse('replay_store_failed')).toMatchObject({ status: 503, retryAfterSeconds: 5 });
    expect(wagErrorResponse('key_fetch_failed')).toMatchObject({ status: 503, retryAfterSeconds: 30 });
  });
});

describe('claimWagKey', () => {
  it('claims a key once', async () => {
    const store = await memoryStore();
    expect(await claimWagKey(store, 'wag-jti:a:x', 60)).toBe(true);
    expect(await claimWagKey(store, 'wag-jti:a:x', 60)).toBe(false);
    expect(await store.ttl('wag-jti:a:x')).toBeGreaterThan(55);
  });

  it('throws when the store has no conditional write', async () => {
    const store = await memoryStore();
    const kv: WagStore = {
      get: (key) => store.get(key),
      exists: (key) => store.exists(key),
      incr: (key) => store.incr(key),
      decr: (key) => store.decr(key),
      set: async () => {
        throw new StorageNotSupportedError('set ifNotExists', 'kv');
      },
    };
    await expect(claimWagKey(kv, 'wag-jti:a:x', 60)).rejects.toBeInstanceOf(StorageNotSupportedError);
  });

  it('throws a storage failure instead of answering', async () => {
    const store = await memoryStore();
    jest.spyOn(store, 'setIfAbsent').mockRejectedValue(new Error('connection reset'));
    await expect(claimWagKey(store, 'wag-jti:a:x', 60)).rejects.toThrow('connection reset');
  });
});

describe('admitWagAgent', () => {
  it('admits at most maxAgents of ten agents arriving at once', async () => {
    const store = await memoryStore();
    const admitted = await Promise.all(
      Array.from({ length: 10 }, (_, index) => admitWagAgent(store, 'acme', `agent-${index}`, 2)),
    );
    expect(admitted.filter(Boolean)).toHaveLength(2);
  });

  it('keeps admitting a known agent', async () => {
    const store = await memoryStore();
    expect(await admitWagAgent(store, 'acme', 'first', 1)).toBe(true);
    expect(await admitWagAgent(store, 'acme', 'second', 1)).toBe(false);
    expect(await admitWagAgent(store, 'acme', 'first', 1)).toBe(true);
  });

  it('counts the same new agent arriving twice at once as one', async () => {
    const store = await memoryStore();
    const results = await Promise.all([
      admitWagAgent(store, 'acme', 'same', 2),
      admitWagAgent(store, 'acme', 'same', 2),
    ]);
    expect(results).toEqual([true, true]);
    expect(await admitWagAgent(store, 'acme', 'other', 2)).toBe(true);
    expect(await admitWagAgent(store, 'acme', 'third', 2)).toBe(false);
  });

  it('keeps budgets per entry', async () => {
    const store = await memoryStore();
    expect(await admitWagAgent(store, 'a', 'agent', 1)).toBe(true);
    expect(await admitWagAgent(store, 'b', 'agent', 1)).toBe(true);
  });
});

describe('bindWagEntry', () => {
  const binding = { id: 'acme', issuer: 'https://wip.example.com', tenant: 'acme' };

  it('records a binding and accepts it again', async () => {
    const store = await memoryStore();
    expect(await bindWagEntry(store, binding)).toBeUndefined();
    expect(await bindWagEntry(store, binding)).toBeUndefined();
  });

  it('refuses the id bound to another issuer, match or tenant', async () => {
    const store = await memoryStore();
    await bindWagEntry(store, binding);
    expect(await bindWagEntry(store, { ...binding, issuer: 'https://other.example.com' })).toBeDefined();
    expect(await bindWagEntry(store, { ...binding, tenant: 'other' })).toBeDefined();
    expect(await bindWagEntry(store, { ...binding, match: { claim: 'team', value: 'a' } })).toBeDefined();
  });

  it('never binds through a read and a separate write on a store without a conditional write', async () => {
    const store = await memoryStore();
    jest.spyOn(store, 'setIfAbsent').mockRejectedValue(new StorageNotSupportedError('setIfAbsent', 'kv'));
    jest.spyOn(store, 'set').mockRejectedValue(new StorageNotSupportedError('set ifNotExists', 'kv'));
    await expect(bindWagEntry(store, binding)).rejects.toBeInstanceOf(StorageNotSupportedError);
    expect(await store.get('wag-entry:acme')).toBeNull();
  });

  it('refuses a binding that cannot be read back after it was recorded', async () => {
    const store = await memoryStore();
    jest.spyOn(store, 'get').mockResolvedValue(null);
    await expect(bindWagEntry(store, binding)).rejects.toThrow(/not found after it was recorded/);
  });
});

describe('checkWagEntryBinding', () => {
  const binding = { id: 'acme', issuer: 'https://wip.example.com', tenant: 'acme' };

  it('records a binding where there is none, and refuses the id with other settings', async () => {
    const store = await memoryStore();
    expect(await checkWagEntryBinding(store, binding)).toBeUndefined();
    expect(await checkWagEntryBinding(store, binding)).toBeUndefined();
    expect(await checkWagEntryBinding(store, { ...binding, tenant: 'other' })).toBeDefined();
  });
});
