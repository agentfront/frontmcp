import { networkInterfaces } from 'node:os';

import { MockOAuthServer } from '../mock-oauth-server';
import { mockServerOrigin } from '../mock-server-origin';
import { TestTokenFactory } from '../token-factory';

/** An address of this machine other than loopback, when it has one. */
const ownAddress = Object.values(networkInterfaces())
  .flat()
  .find((address) => address?.family === 'IPv4' && !address.internal)?.address;

describe('mockServerOrigin', () => {
  it('names localhost for the default and the wildcard binds, the address for another, and an advertised origin first', () => {
    expect(mockServerOrigin(4100)).toBe('http://localhost:4100');
    for (const host of ['127.0.0.1', '::1', '0.0.0.0', '::'])
      expect(mockServerOrigin(4100, host)).toBe('http://localhost:4100');
    expect(mockServerOrigin(4100, '192.168.1.10')).toBe('http://192.168.1.10:4100');
    expect(mockServerOrigin(4100, 'fd00::10')).toBe('http://[fd00::10]:4100');
    expect(mockServerOrigin(4100, '0.0.0.0', 'http://oauth.test:9000/')).toBe('http://oauth.test:9000');
    const slashes = '/'.repeat(100_000);
    const started = performance.now();
    expect(mockServerOrigin(4100, undefined, `http://oauth.test:9000${slashes}x${slashes}`)).toMatch(/x$/);
    expect(performance.now() - started).toBeLessThan(100);
  });
});

describe('MockOAuthServer URLs', () => {
  let server: MockOAuthServer | undefined;

  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  (ownAddress ? it : it.skip)('names the address it listens on, where its JWKS answers', async () => {
    server = new MockOAuthServer(new TestTokenFactory(), { host: ownAddress });
    const info = await server.start();

    expect(info.baseUrl).toBe(`http://${ownAddress}:${info.port}`);
    expect(info.issuer).toBe(info.baseUrl);
    expect((await fetch(info.jwksUrl)).status).toBe(200);
  });

  it('names an advertised origin in every URL it hands out', async () => {
    server = new MockOAuthServer(new TestTokenFactory(), {
      host: '0.0.0.0',
      advertisedOrigin: 'http://oauth.test:9000',
    });
    const info = await server.start();

    expect(info).toMatchObject({
      baseUrl: 'http://oauth.test:9000',
      issuer: 'http://oauth.test:9000',
      jwksUrl: 'http://oauth.test:9000/.well-known/jwks.json',
    });
  });
});
