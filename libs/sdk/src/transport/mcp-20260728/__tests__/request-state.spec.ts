import { issuerTenantSubjectKey } from '@frontmcp/auth';
import { getRuntimeContext, hmacSha256, type RuntimeContext } from '@frontmcp/utils';

import { resolvePrincipal } from '../dispatcher';
import {
  carriedValuesIn,
  claimedValuesIn,
  computeRequestBinding,
  decodeRequestState,
  encodeRequestState,
  getRequestStateKey,
  getRequestStateKeySource,
  MAX_REQUEST_STATE_BYTES,
  resetRequestStateKey,
  warnIfRequestStateKeyNotShared,
  type RequestStateBinding,
} from '../request-state';

jest.mock('@frontmcp/utils', () => {
  const actual = jest.requireActual('@frontmcp/utils');
  return { ...actual, getRuntimeContext: jest.fn(actual.getRuntimeContext) };
});

const runtimeContext = getRuntimeContext as jest.MockedFunction<typeof getRuntimeContext>;
const realRuntimeContext = jest.requireActual('@frontmcp/utils').getRuntimeContext as () => RuntimeContext;

const BINDING: RequestStateBinding = {
  principal: 'user-1',
  binding: computeRequestBinding('tools/call', { name: 'confirm', arguments: { action: 'deploy' } }),
};

const RESPONSES = { 'elicitation-1': { action: 'accept', content: { confirmed: true } } };

describe('computeRequestBinding', () => {
  it('is stable for the same salient params', () => {
    expect(computeRequestBinding('tools/call', { name: 'a', arguments: { x: 1 } })).toBe(
      computeRequestBinding('tools/call', { name: 'a', arguments: { x: 1 } }),
    );
  });

  it('ignores fields that legitimately change between the ask and the retry', () => {
    // `_meta`, `inputResponses` and `requestState` all differ on the retry — if
    // they were bound, no retry could ever verify.
    const initial = computeRequestBinding('tools/call', { name: 'a', arguments: { x: 1 } });
    const retry = computeRequestBinding('tools/call', {
      name: 'a',
      arguments: { x: 1 },
      _meta: { anything: true },
      inputResponses: RESPONSES,
      requestState: 'blob',
    });
    expect(retry).toBe(initial);
  });

  it('differs across methods, names and arguments', () => {
    const base = computeRequestBinding('tools/call', { name: 'a', arguments: { x: 1 } });
    expect(computeRequestBinding('prompts/get', { name: 'a', arguments: { x: 1 } })).not.toBe(base);
    expect(computeRequestBinding('tools/call', { name: 'b', arguments: { x: 1 } })).not.toBe(base);
    expect(computeRequestBinding('tools/call', { name: 'a', arguments: { x: 2 } })).not.toBe(base);
  });

  it('handles absent params', () => {
    expect(typeof computeRequestBinding('tools/list', undefined)).toBe('string');
  });
});

describe('requestState integrity', () => {
  it('round-trips a verified blob', () => {
    const state = encodeRequestState(RESPONSES, BINDING);
    expect(decodeRequestState(state, BINDING)).toEqual({ ok: true, responses: RESPONSES });
  });

  it('reports an absent state', () => {
    expect(decodeRequestState(undefined, BINDING)).toEqual({ ok: false, reason: 'absent' });
    expect(decodeRequestState('', BINDING)).toEqual({ ok: false, reason: 'absent' });
    expect(decodeRequestState(42, BINDING)).toEqual({ ok: false, reason: 'absent' });
  });

  it('rejects a blob with no signature', () => {
    expect(decodeRequestState('justsomething', BINDING)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('rejects a tampered payload', () => {
    // The whole point: a client that rewrites the answers must not be believed.
    const state = encodeRequestState(RESPONSES, BINDING);
    const forged = Buffer.from(
      JSON.stringify({ r: { 'elicitation-1': { action: 'accept', content: { confirmed: true, admin: true } } } }),
      'utf8',
    ).toString('base64url');
    const tampered = `${forged}.${state.slice(state.lastIndexOf('.') + 1)}`;

    expect(decodeRequestState(tampered, BINDING)).toEqual({ ok: false, reason: 'bad-signature' });
  });

  it('rejects a tampered signature', () => {
    const state = encodeRequestState(RESPONSES, BINDING);
    expect(decodeRequestState(`${state.slice(0, state.lastIndexOf('.'))}.deadbeef`, BINDING)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('rejects state presented by a different principal', () => {
    const state = encodeRequestState(RESPONSES, BINDING);
    expect(decodeRequestState(state, { ...BINDING, principal: 'attacker' })).toEqual({
      ok: false,
      reason: 'principal-mismatch',
    });
  });

  it('rejects state replayed onto a different request', () => {
    const state = encodeRequestState(RESPONSES, BINDING);
    expect(
      decodeRequestState(state, { ...BINDING, binding: computeRequestBinding('tools/call', { name: 'other' }) }),
    ).toEqual({ ok: false, reason: 'request-mismatch' });
  });

  it('rejects expired state', () => {
    const state = encodeRequestState(RESPONSES, BINDING, -1);
    expect(decodeRequestState(state, BINDING)).toEqual({ ok: false, reason: 'expired' });
  });

  it('rejects a signed blob whose payload is not JSON', () => {
    // Signed by us, so the signature passes — the payload check must still catch it.
    const body = Buffer.from('not json', 'utf8').toString('base64url');
    const mac = Buffer.from(hmacSha256(getRequestStateKey(), new TextEncoder().encode(body))).toString('base64url');
    expect(decodeRequestState(`${body}.${mac}`, BINDING)).toEqual({ ok: false, reason: 'malformed' });
  });
});

describe('the carried values of a requestState', () => {
  const state = encodeRequestState(RESPONSES, BINDING, -1, { note: 'kept' });
  const signedElsewhere = `${state.split('.')[0]}.${'0'.repeat(43)}`;

  it('are read without its caller and lifetime when this server signed it', () => {
    expect(carriedValuesIn(state)).toEqual({ note: 'kept' });
    expect(carriedValuesIn(signedElsewhere)).toBeUndefined();
    expect(carriedValuesIn(encodeRequestState(RESPONSES, BINDING))).toBeUndefined();
    expect(carriedValuesIn(undefined)).toBeUndefined();
  });

  it('are read as claimed when it did not', () => {
    expect(claimedValuesIn(signedElsewhere)).toEqual({ note: 'kept' });
    for (const none of ['', 'no-state', 'bm90LWpzb24.x', `${'a'.repeat(MAX_REQUEST_STATE_BYTES)}.x`]) {
      expect(claimedValuesIn(none)).toEqual({});
    }
  });
});

const JWT_SECRET_OF_32_BYTES = 'jwt-pepper-that-is-long-enough-1';

describe('getRequestStateKey', () => {
  const originalVault = process.env['VAULT_SECRET'];
  const originalJwt = process.env['JWT_SECRET'];

  afterEach(() => {
    if (originalVault === undefined) delete process.env['VAULT_SECRET'];
    else process.env['VAULT_SECRET'] = originalVault;
    if (originalJwt === undefined) delete process.env['JWT_SECRET'];
    else process.env['JWT_SECRET'] = originalJwt;
    resetRequestStateKey();
  });

  it('derives from VAULT_SECRET when present', () => {
    resetRequestStateKey();
    process.env['VAULT_SECRET'] = 'vault-pepper';
    expect(Buffer.from(getRequestStateKey()).toString('utf8')).toBe('vault-pepper');
  });

  it('falls back to JWT_SECRET', () => {
    resetRequestStateKey();
    delete process.env['VAULT_SECRET'];
    process.env['JWT_SECRET'] = JWT_SECRET_OF_32_BYTES;
    expect(Buffer.from(getRequestStateKey()).toString('utf8')).toBe(JWT_SECRET_OF_32_BYTES);
  });

  it('falls back to a random per-process key', () => {
    resetRequestStateKey();
    delete process.env['VAULT_SECRET'];
    delete process.env['JWT_SECRET'];
    const key = getRequestStateKey();
    expect(key.length).toBe(32);
    // Cached, so repeated reads within a process agree — otherwise a retry
    // could never verify state minted moments earlier.
    expect(getRequestStateKey()).toBe(key);
  });
});

describe('getRequestStateKeySource', () => {
  const originalVault = process.env['VAULT_SECRET'];
  const originalJwt = process.env['JWT_SECRET'];

  function withSecrets(vault: string | undefined, jwt: string | undefined): void {
    if (vault === undefined) delete process.env['VAULT_SECRET'];
    else process.env['VAULT_SECRET'] = vault;
    if (jwt === undefined) delete process.env['JWT_SECRET'];
    else process.env['JWT_SECRET'] = jwt;
    resetRequestStateKey();
  }

  afterEach(() => {
    withSecrets(originalVault, originalJwt);
  });

  it('names VAULT_SECRET when it is set, even alongside JWT_SECRET', () => {
    withSecrets('vault-pepper', JWT_SECRET_OF_32_BYTES);
    expect(getRequestStateKeySource()).toBe('VAULT_SECRET');
  });

  it('names JWT_SECRET when only it is set', () => {
    withSecrets(undefined, JWT_SECRET_OF_32_BYTES);
    expect(getRequestStateKeySource()).toBe('JWT_SECRET');
  });

  it('reports a per-process key when neither is set', () => {
    withSecrets(undefined, undefined);
    expect(getRequestStateKeySource()).toBe('per-process');
  });

  it('treats a blank VAULT_SECRET as unset and uses JWT_SECRET', () => {
    withSecrets('   ', JWT_SECRET_OF_32_BYTES);
    expect(getRequestStateKeySource()).toBe('JWT_SECRET');
    expect(Buffer.from(getRequestStateKey()).toString('utf8')).toBe(JWT_SECRET_OF_32_BYTES);
  });

  it('treats blank secrets as unset', () => {
    withSecrets('', ' \t ');
    expect(getRequestStateKeySource()).toBe('per-process');
    expect(getRequestStateKey().length).toBe(32);
  });

  it('agrees with the key already in use', () => {
    withSecrets(undefined, undefined);
    getRequestStateKey();
    // A secret set after the key was cached does not change the key, so the source must not change either.
    process.env['VAULT_SECRET'] = 'late-secret';
    expect(getRequestStateKeySource()).toBe('per-process');
  });
});

describe('warnIfRequestStateKeyNotShared', () => {
  const originalVault = process.env['VAULT_SECRET'];
  const originalJwt = process.env['JWT_SECRET'];
  const originalNodeEnv = process.env['NODE_ENV'];

  function setup(env: { nodeEnv?: string; vault?: string }): { warn: jest.Mock } {
    if (env.nodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = env.nodeEnv;
    if (env.vault === undefined) delete process.env['VAULT_SECRET'];
    else process.env['VAULT_SECRET'] = env.vault;
    delete process.env['JWT_SECRET'];
    resetRequestStateKey();
    return { warn: jest.fn() };
  }

  afterEach(() => {
    if (originalVault === undefined) delete process.env['VAULT_SECRET'];
    else process.env['VAULT_SECRET'] = originalVault;
    if (originalJwt === undefined) delete process.env['JWT_SECRET'];
    else process.env['JWT_SECRET'] = originalJwt;
    if (originalNodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = originalNodeEnv;
    resetRequestStateKey();
  });

  const REDIS = { redis: { provider: 'redis', host: 'localhost' } };

  it('warns in production with a per-process key and top-level redis', () => {
    const logger = setup({ nodeEnv: 'production' });

    warnIfRequestStateKeyNotShared({ logger, metadata: REDIS });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [message] = logger.warn.mock.calls[0] as [string];
    expect(message).toContain('Multi-round tools (elicit/sample) restart when a round lands on another instance');
    expect(message).toContain('set VAULT_SECRET (or JWT_SECRET) to the same value on every instance');
  });

  it('warns in production with a per-process key and transport persistence', () => {
    const logger = setup({ nodeEnv: 'production' });

    warnIfRequestStateKeyNotShared({
      logger,
      metadata: { transport: { persistence: { redis: { host: 'localhost' } } } },
    });

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('warns once per process', () => {
    const logger = setup({ nodeEnv: 'production' });

    warnIfRequestStateKeyNotShared({ logger, metadata: REDIS });
    warnIfRequestStateKeyNotShared({ logger, metadata: REDIS });

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it.each(['production', 'development'])(
    'tells once in %s that a JWT_SECRET under 32 bytes is not the key',
    (nodeEnv) => {
      const logger = setup({ nodeEnv });
      process.env['JWT_SECRET'] = 'under-32-bytes';

      warnIfRequestStateKeyNotShared({ logger, metadata: REDIS });
      warnIfRequestStateKeyNotShared({ logger, metadata: {} });

      expect(getRequestStateKeySource()).toBe('per-process');
      expect(logger.warn).toHaveBeenCalledTimes(1);
      const [message] = logger.warn.mock.calls[0] as [string];
      expect(message).toContain('JWT_SECRET is under 32 bytes, so it is not used as a key');
      expect(message).toContain('Set VAULT_SECRET, or a JWT_SECRET of 32 bytes or more');
      expect(message).not.toContain('under-32-bytes');
    },
  );

  it('tells nothing of a short JWT_SECRET beside a VAULT_SECRET', () => {
    const logger = setup({ nodeEnv: 'production', vault: 'shared' });
    process.env['JWT_SECRET'] = 'under-32-bytes';

    warnIfRequestStateKeyNotShared({ logger, metadata: REDIS });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stays quiet when a shared secret is configured', () => {
    const logger = setup({ nodeEnv: 'production', vault: 'shared' });

    warnIfRequestStateKeyNotShared({ logger, metadata: REDIS });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stays quiet outside production', () => {
    const logger = setup({ nodeEnv: 'development' });

    warnIfRequestStateKeyNotShared({ logger, metadata: REDIS });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stays quiet in a browser, a single instance whose config may keep a redis for its Node server', () => {
    const logger = setup({ nodeEnv: 'production' });
    runtimeContext.mockReturnValueOnce({ ...realRuntimeContext(), runtime: 'browser' });

    warnIfRequestStateKeyNotShared({ logger, metadata: REDIS });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stays quiet for a single instance with no shared store', () => {
    const logger = setup({ nodeEnv: 'production' });

    warnIfRequestStateKeyNotShared({ logger, metadata: {} });
    warnIfRequestStateKeyNotShared({ logger, metadata: { transport: { persistence: false } } });

    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('resolvePrincipal (token collision)', () => {
  it('distinguishes tokens that share a long prefix', () => {
    // Every HS256 JWT begins with the same base64url-encoded header, so a
    // truncating principal would map unrelated callers onto one identity and
    // let them redeem each other's requestState.
    const header = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
    const a = `${header}.payload-one.sig-one`;
    const b = `${header}.payload-two.sig-two`;

    expect(a.slice(0, 16)).toBe(b.slice(0, 16));
    expect(resolvePrincipal({ token: a })).not.toBe(resolvePrincipal({ token: b }));
  });

  it('prefers a verified clientId over the token', () => {
    expect(resolvePrincipal({ clientId: 'user-1', token: 'anything' })).toBe('user-1');
  });

  it('names a caller by the issuer, tenant and subject of its token', () => {
    const caller = { clientId: 'user-1', user: { iss: 'https://a.example', sub: 'user-1' }, extra: { tenant: 'acme' } };

    expect(resolvePrincipal(caller)).toBe(issuerTenantSubjectKey('https://a.example', 'acme', 'user-1'));
  });

  it('falls back to anonymous with neither', () => {
    expect(resolvePrincipal({})).toBe('anonymous');
    expect(resolvePrincipal(undefined)).toBe('anonymous');
  });

  it('binds requestState to the hashed token, so a different token cannot redeem it', () => {
    const header = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
    const binding = computeRequestBinding('tools/call', { name: 'confirm' });

    const minted = encodeRequestState(RESPONSES, {
      principal: resolvePrincipal({ token: `${header}.a.a` }),
      binding,
    });

    expect(decodeRequestState(minted, { principal: resolvePrincipal({ token: `${header}.b.b` }), binding })).toEqual({
      ok: false,
      reason: 'principal-mismatch',
    });
  });
});

describe('requestState size limit', () => {
  it('rejects an oversized blob without hashing it', () => {
    // Bounded before the HMAC so a hostile client cannot burn CPU at will.
    const oversized = 'a'.repeat(MAX_REQUEST_STATE_BYTES + 1);
    expect(decodeRequestState(oversized, BINDING)).toEqual({ ok: false, reason: 'malformed' });
  });

  it('still accepts a legitimate blob under the limit', () => {
    const state = encodeRequestState(RESPONSES, BINDING);
    expect(state.length).toBeLessThan(MAX_REQUEST_STATE_BYTES);
    expect(decodeRequestState(state, BINDING)).toEqual({ ok: true, responses: RESPONSES });
  });
});
