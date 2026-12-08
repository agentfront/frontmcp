import { InvalidRequestParamsError } from '../../../errors';
import { idempotencyOwner, requestIdempotencyKey, resolveIdempotencyKey, taskIdempotencyKey } from '../idempotency-key';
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

  it("keeps one subject's results apart per tenant and per issuer, and the same for one identity", () => {
    const caller = (iss: string, tenant?: string) => ({
      authInfo: { extra: { sub: 'alice', user: { sub: 'alice', iss }, ...(tenant ? { tenant } : {}) } },
    });
    const acme = idempotencyOwner(caller('https://idp.example', 'acme'));

    expect(acme).toBe(idempotencyOwner(caller('https://idp.example', 'acme')));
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
    expect(idempotencyStorageConfig({ redis: { provider: 'upstash' }, sqlite: { path: '/tmp/s.sqlite' } })).toMatchObject(
      { type: 'upstash' },
    );
  });

  it('keeps results in memory with store: false', () => {
    expect(
      idempotencyStorageConfig({ idempotency: { store: false }, redis: { provider: 'redis', host: 'localhost' } }),
    ).toMatchObject({ type: 'memory' });
  });
});
