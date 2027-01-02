import { sha256Hex } from '@frontmcp/utils';

import { serverKeyPart } from '../../../common/utils/server-keys.utils';
import { InvalidRequestParamsError } from '../../../errors';
import {
  idempotencyCaller,
  idempotencyOwner,
  requestIdempotencyKey,
  resolveIdempotencyKey,
  taskIdempotencyKey,
} from '../idempotency-key';
import { idempotencyStorageConfig } from '../idempotency-store';

describe('idempotency keys', () => {
  it("reads the client's key from _meta['frontmcp/idempotency-key']", () => {
    expect(requestIdempotencyKey({ 'frontmcp/idempotency-key': 'order-17' })).toBe('order-17');
    expect(requestIdempotencyKey({ progressToken: 1 })).toBeUndefined();
    expect(requestIdempotencyKey(undefined)).toBeUndefined();
  });

  it.each([[''], [42], ['has space'], ['x'.repeat(256)]])('refuses %p as invalid params', (value) => {
    expect(() => requestIdempotencyKey({ 'frontmcp/idempotency-key': value })).toThrow(InvalidRequestParamsError);
  });

  it("prefers a dispatcher's key, then the client's, then the task's", () => {
    const meta = { 'frontmcp/idempotency-key': 'client-key' };
    expect(resolveIdempotencyKey({ idempotencyKey: 'script-key' }, meta, 'task-1')).toBe('script-key');
    expect(resolveIdempotencyKey({}, meta, 'task-1')).toBe('client-key');
    expect(resolveIdempotencyKey({}, undefined, 'task-1')).toBe(taskIdempotencyKey('task-1'));
    expect(resolveIdempotencyKey({}, undefined, undefined)).toBeUndefined();
  });

  it('derives the same key on every run of a task, another for another task', () => {
    expect(taskIdempotencyKey('task-1')).toBe(taskIdempotencyKey('task-1'));
    expect(taskIdempotencyKey('task-1')).not.toBe(taskIdempotencyKey('task-2'));
  });

  it('keys results by the signed-in user, else the verified session, never an anonymous caller', () => {
    expect(idempotencyOwner({ authInfo: { extra: { sub: 'alice' } }, verifiedSessionId: 's-1' })).toBe('user:alice');
    expect(idempotencyOwner({ authInfo: { clientId: 'anon:42' }, verifiedSessionId: 's-1' })).toBe('session:s-1');
    expect(idempotencyOwner({ authInfo: { clientId: 'anon:42' } })).toBeUndefined();
    expect(idempotencyOwner(undefined)).toBeUndefined();
  });

  it('knows a user by `extra.userId`, `extra.sub` or `user`, whatever token and session they come with', () => {
    const owner = idempotencyOwner({ authInfo: { user: { sub: 'alice' } } });

    expect(owner).toBe('user:alice');
    for (const authInfo of [
      { user: { sub: 'alice' }, clientId: 'desk-app', token: 'token-1' },
      { extra: { user: { sub: 'alice' } } },
      { extra: { sub: 'alice' }, user: { sub: 'service' } },
      { extra: { userId: 'alice', sub: 'service' } },
    ]) {
      expect(idempotencyOwner({ authInfo, verifiedSessionId: 's-1' })).toBe(owner);
    }
  });

  it('tells callers without a subject apart by their token and their tenant', () => {
    const verifiedSessionId = 's-1';
    const owners = [
      { clientId: 'desk-app', token: 'token-1' },
      { clientId: 'desk-app', token: 'token-2' },
      { clientId: 'desk-app' },
      { token: 'token-1' },
      { token: 'token-2' },
      { token: 'token-1', extra: { tenant: 'acme' } },
      { extra: { tenant: 'acme' } },
      { extra: { tenant: 'globex' } },
      {},
    ].map((authInfo) => idempotencyOwner({ authInfo, verifiedSessionId }));

    expect(new Set(owners).size).toBe(owners.length);
    expect(owners.at(-1)).toBe('session:s-1');
    expect(owners.join()).not.toContain('token-1');
    // A subject an entry point fills in names no one
    const filledIn = { user: { sub: 'direct', iss: 'direct' }, clientId: 'direct' };
    expect(idempotencyOwner({ authInfo: { ...filledIn, token: 'token-1' }, verifiedSessionId })).toBe(owners[3]);
  });

  it('counts an application once for all its tokens, and a session as an anonymous caller', () => {
    const verifiedSessionId = 's-1';
    for (const extra of [{}, { signInIssuer: '' }, { signInIssuer: 'https://idp.example' }]) {
      const [first, second] = ['token-1', 'token-2'].map((token) =>
        idempotencyCaller({ authInfo: { clientId: 'desk-app', token, extra } }),
      );
      expect(first).toMatchObject({ isAnonymous: false });
      expect(second).toMatchObject({ id: first?.id, isAnonymous: false });
      expect(second?.owner).not.toBe(first?.owner);
    }
    expect(idempotencyCaller({ authInfo: { extra: { sub: 'alice' } }, verifiedSessionId })).toEqual({
      owner: 'user:alice',
      id: 'user:alice',
      isAnonymous: false,
    });
    expect(idempotencyCaller({ verifiedSessionId })).toEqual({
      owner: 'session:s-1',
      id: 'session:s-1',
      isAnonymous: true,
    });
    expect(idempotencyCaller({ authInfo: { token: 't' }, verifiedSessionId })?.isAnonymous).toBe(true);
  });

  it('tells an application from a user of the same name', () => {
    for (const issuer of [undefined, '', 'https://idp.example']) {
      const extra = { signInIssuer: issuer };
      const [application, user] = [
        { clientId: 'desk', extra },
        { user: { sub: 'desk' }, extra },
      ];

      expect(idempotencyOwner({ authInfo: application })).not.toBe(idempotencyOwner({ authInfo: user }));
    }
  });

  it('tells an owner of several parts from one whose session or client id is spelled like them', () => {
    const token = 'token-1';
    const ownersOf = (...callers: Array<[string, object]>) =>
      callers.map(([verifiedSessionId, authInfo]) => idempotencyOwner({ authInfo, verifiedSessionId }));
    const owners = ownersOf(
      ['s-1', { extra: { tenant: 'acme' } }],
      ['s-1:tenant:acme', {}],
      ['s-1', { token }],
      [`s-1:token:${sha256Hex(token)}`, {}],
      ['s-1', { clientId: 'desk', token }],
      ['s-1', { clientId: `desk:token:${sha256Hex(token)}` }],
    );

    expect(new Set(owners).size).toBe(owners.length);
  });

  it('knows a user a host names `direct` in `extra` as that user', () => {
    const filledIn = { user: { sub: 'direct', iss: 'direct' }, clientId: 'direct' };
    const [userId, sub] = [{ userId: 'direct' }, { sub: 'direct' }].map((extra) => ({
      authInfo: { ...filledIn, extra },
      verifiedSessionId: 's-1',
    }));

    expect(idempotencyOwner(userId)).toMatch(/^user:/);
    expect(idempotencyOwner(sub)).toBe(idempotencyOwner(userId));
    expect(idempotencyOwner({ ...userId, verifiedSessionId: 's-2' })).toBe(idempotencyOwner(userId));
  });

  it('knows the anonymous caller of a verified request by the session, with any token', () => {
    const user = { sub: 'anon:42', iss: 'https://mcp.example' };

    expect(idempotencyOwner({ authInfo: { user, clientId: 'anon:42', token: 't-1' }, verifiedSessionId: 's-1' })).toBe(
      'session:s-1',
    );
  });

  it("keeps one subject's results apart per tenant and per issuer, and the same for one identity", () => {
    const caller = (iss: string, tenant?: string) => ({
      authInfo: { extra: { sub: 'alice', user: { sub: 'alice', iss }, ...(tenant ? { tenant } : {}) } },
    });
    const acme = idempotencyOwner(caller('https://idp.example', 'acme'));

    expect(acme).toBe(idempotencyOwner(caller('https://idp.example', 'acme')));
    expect(acme).toBe(idempotencyOwner(caller('https://idp.example/', 'acme')));
    expect(acme).not.toBe(idempotencyOwner(caller('https://idp.example', 'globex')));
    expect(acme).not.toBe(idempotencyOwner(caller('https://idp.example')));
    expect(acme).not.toBe(idempotencyOwner(caller('https://other-idp.example', 'acme')));
    expect(idempotencyOwner(caller('https://idp.example'))).not.toBe(idempotencyOwner(caller('https://other.example')));
  });
});

describe('idempotencyStorageConfig', () => {
  it('uses idempotency.store first', () => {
    expect(
      idempotencyStorageConfig({
        idempotency: { store: { sqlite: { path: '/tmp/idem.sqlite' }, keyPrefix: 'pay:' } },
        redis: { provider: 'redis', host: 'localhost' },
      }),
    ).toMatchObject({ type: 'sqlite', sqlite: { path: '/tmp/idem.sqlite' }, prefix: 'pay:' });
  });

  it('keeps results in D1 or a Durable Object when idempotency.store names it', () => {
    const redis = { provider: 'redis', host: 'localhost' };
    const cloudflareD1 = { binding: 'RESULTS_DB' };

    expect(
      idempotencyStorageConfig({ idempotency: { store: { type: 'cloudflare-d1', cloudflareD1 } }, redis }),
    ).toEqual({ type: 'cloudflare-d1', cloudflareD1, prefix: 'mcp:idempotency:', fallback: 'error' });
    expect(
      idempotencyStorageConfig({
        idempotency: { store: { type: 'cloudflare-durable-object', keyPrefix: 'pay:' } },
        redis,
      }),
    ).toEqual({ type: 'cloudflare-durable-object', prefix: 'pay:', fallback: 'error' });
  });

  it.each(['cloudflare-d1', 'cloudflare-durable-object'] as const)(
    'gives each server a default prefix of its own on %s, and uses a keyPrefix as it is',
    (type) => {
      const prefixOf = (serverName: string, keyPrefix?: string) =>
        idempotencyStorageConfig({ serverName, idempotency: { store: { type, keyPrefix } } }).prefix;

      expect(prefixOf('desk')).toBe(`mcp:idempotency:${serverKeyPart('desk')}:`);
      expect(prefixOf('front-desk')).not.toBe(prefixOf('desk'));
      expect(prefixOf('desk', 'pay:')).toBe('pay:');
    },
  );

  it.each([
    ["the server's redis", { redis: { provider: 'redis' as const, host: 'localhost', keyPrefix: 'app:' } }],
    ["the server's sqlite", { sqlite: { path: '/tmp/s.sqlite' } }],
    ['idempotency.store.redis', { idempotency: { store: { redis: { host: 'localhost' } } } }],
    ['idempotency.store.sqlite', { idempotency: { store: { sqlite: { path: '/tmp/i.sqlite' } } } }],
  ])('gives each server a default prefix of its own in %s, and uses a keyPrefix as it is', (_store, sources) => {
    const prefixOf = (serverName: string, keyPrefix?: string) => {
      const store = { ...(sources as { idempotency?: { store: object } }).idempotency?.store, keyPrefix };
      return idempotencyStorageConfig({ serverName, ...sources, idempotency: { store } }).prefix;
    };

    expect(prefixOf('desk')).toBe(`mcp:idempotency:${serverKeyPart('desk')}:`);
    expect(prefixOf('front-desk')).not.toBe(prefixOf('desk'));
    expect(prefixOf('desk', 'mcp:idempotency:')).toBe('mcp:idempotency:');
    expect(prefixOf('desk', '{pay}:')).toBe('{pay}:');
  });

  it("falls back to the server's redis, then its sqlite, then memory", () => {
    expect(idempotencyStorageConfig({ redis: { provider: 'redis', host: 'localhost' } })).toMatchObject({
      type: 'redis',
      prefix: 'mcp:idempotency:',
    });
    expect(idempotencyStorageConfig({ sqlite: { path: '/tmp/s.sqlite' } })).toMatchObject({ type: 'sqlite' });
    expect(idempotencyStorageConfig({})).toMatchObject({ type: 'memory' });
  });

  it('shares results through Upstash, from idempotency.store.redis or the server redis', () => {
    const upstash = { provider: 'upstash' as const, url: 'https://eu1.upstash.io', token: 'upstash-token' };

    expect(idempotencyStorageConfig({ idempotency: { store: { redis: upstash } } })).toEqual({
      type: 'upstash',
      upstash: { url: 'https://eu1.upstash.io', token: 'upstash-token' },
      prefix: 'mcp:idempotency:',
      fallback: 'error',
    });
    expect(
      idempotencyStorageConfig({ redis: { provider: 'upstash' }, sqlite: { path: '/tmp/s.sqlite' } }),
    ).toMatchObject({ type: 'upstash' });
  });

  it('keeps results in memory with store: false', () => {
    expect(
      idempotencyStorageConfig({ idempotency: { store: false }, redis: { provider: 'redis', host: 'localhost' } }),
    ).toMatchObject({ type: 'memory' });
  });
});
