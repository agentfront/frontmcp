/**
 * DcrClientRegistry — dynamic-registration cap.
 *
 * `POST /oauth/register` may be open to anyone, so the registry bounds the dynamic clients it keeps. Once full, a
 * registration no token was issued to for an hour makes way for a new one, and with a token storage the least
 * recently used client does (it is read back from there). Otherwise a new registration is refused, every registered
 * client (confidential ones included) is kept, and pre-registered / declarative clients never count toward the cap.
 */
import { MemoryStorageAdapter } from '@frontmcp/utils';

import { DcrClientRegistry, type RegisteredClient } from '../dcr-client.registry';

const HOUR_MS = 60 * 60 * 1000;
const nowSeconds = () => Math.floor(Date.now() / 1000);

function mkClient(id: string, createdAt = nowSeconds(), opts: Partial<RegisteredClient> = {}): RegisteredClient {
  return {
    client_id: id,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code'],
    response_types: ['code'],
    redirect_uris: ['http://localhost/cb'],
    created_at: createdAt,
    dev: true,
    ...opts,
  };
}

describe('DcrClientRegistry — dynamic registration cap', () => {
  it('rejects new registrations once the cap holds recent ones, and retains existing clients', () => {
    const registry = new DcrClientRegistry({ maxDynamicClients: 3 });
    expect(registry.register(mkClient('c1'))).toBe(true);
    expect(registry.register(mkClient('c2'))).toBe(true);
    expect(registry.register(mkClient('c3'))).toBe(true);

    // Cap reached → the 4th registration is rejected.
    expect(registry.register(mkClient('c4'))).toBe(false);

    // c1..c3 are all retained; c4 was never stored.
    expect(registry.has('c1')).toBe(true);
    expect(registry.has('c2')).toBe(true);
    expect(registry.has('c3')).toBe(true);
    expect(registry.has('c4')).toBe(false);
  });

  it('preserves an existing confidential client instead of evicting it', () => {
    const registry = new DcrClientRegistry({ maxDynamicClients: 2 });
    registry.register(
      mkClient('conf', nowSeconds(), { token_endpoint_auth_method: 'client_secret_post', client_secret: 's' }),
    );
    registry.register(mkClient('c2'));

    // Cap reached — a new registration is rejected, and the confidential client stays.
    expect(registry.register(mkClient('c3'))).toBe(false);
    expect(registry.has('conf')).toBe(true);
    expect((registry.get('conf') as RegisteredClient).client_secret).toBe('s');
  });

  it('keeps at most `cap` dynamic clients across many attempts (the FIRST cap survive)', () => {
    const registry = new DcrClientRegistry({ maxDynamicClients: 5 });
    let accepted = 0;
    for (let i = 0; i < 100; i++) if (registry.register(mkClient(`c${i}`))) accepted++;
    expect(accepted).toBe(5);
    const remaining = Array.from({ length: 100 }, (_, i) => `c${i}`).filter((id) => registry.has(id));
    expect(remaining).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
  });

  it('allows re-registering (updating) an existing dynamic client id even at capacity', () => {
    const registry = new DcrClientRegistry({ maxDynamicClients: 1 });
    expect(registry.register(mkClient('c1'))).toBe(true);
    // Same id → update, not growth → allowed even though the cap is reached.
    expect(registry.register(mkClient('c1', nowSeconds(), { client_name: 'renamed' }))).toBe(true);
    expect((registry.get('c1') as RegisteredClient).client_name).toBe('renamed');
  });

  it('never counts pre-registered/declarative clients toward the cap', () => {
    const registry = new DcrClientRegistry({
      maxDynamicClients: 1,
      clients: [{ clientId: 'trusted', redirectUris: ['http://localhost/cb'] }],
    });
    expect(registry.register(mkClient('dyn1'))).toBe(true); // 1 dynamic → at cap
    expect(registry.register(mkClient('dyn2'))).toBe(false); // rejected

    expect(registry.has('trusted')).toBe(true);
    expect(registry.has('dyn1')).toBe(true);
    expect(registry.has('dyn2')).toBe(false);
  });

  it('falls back to the 1000 default cap for every invalid maxDynamicClients (negative/NaN/fractional/infinite)', () => {
    for (const bad of [-1, NaN, 1.5, Infinity]) {
      const registry = new DcrClientRegistry({ maxDynamicClients: bad as number });
      // The default fallback (1000) must apply exactly: 1000 accepted, 1001st rejected.
      for (let i = 0; i < 1000; i++) {
        expect(registry.register(mkClient(`c${i}`))).toBe(true);
      }
      expect(registry.register(mkClient('c1000'))).toBe(false);
    }
  });

  it('lets a registration no token was issued to for an hour make way, oldest first', async () => {
    const registry = new DcrClientRegistry({ maxDynamicClients: 2 });
    const hourAgo = Math.floor((Date.now() - HOUR_MS) / 1000);
    registry.register(mkClient('old-unused', hourAgo - 60));
    registry.register(mkClient('older-but-used', hourAgo - 120));
    await registry.touch('older-but-used');

    expect(registry.register(mkClient('new-1'))).toBe(true);
    expect(registry.has('old-unused')).toBe(false);
    expect(registry.has('older-but-used')).toBe(true);
    expect(registry.register(mkClient('new-2'))).toBe(false);
  });

  it('frees the cap once the registrations that filled it have gone unused for an hour', () => {
    const registry = new DcrClientRegistry({ maxDynamicClients: 3 });
    for (const id of ['a', 'b', 'c']) registry.register(mkClient(id));
    expect(registry.register(mkClient('d'))).toBe(false);

    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + HOUR_MS);
    try {
      expect(registry.register(mkClient('d'))).toBe(true);
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('with a token storage, lets the least recently used client make way, and reads it back from there', async () => {
    const storage = new MemoryStorageAdapter();
    await storage.connect();
    const registry = new DcrClientRegistry({ maxDynamicClients: 2 });
    registry.useStore(storage);
    for (const id of ['a', 'b']) {
      registry.register(mkClient(id));
      await registry.persist(mkClient(id));
    }
    await registry.touch('a');

    expect(registry.register(mkClient('c'))).toBe(true);
    expect(registry.get('b')).toBeUndefined();
    expect(registry.get('a')).toBeDefined();
    expect((await registry.load('b'))?.client_id).toBe('b');
  });
});
