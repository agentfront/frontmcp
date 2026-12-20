/**
 * The in-memory client-metadata cache holds at most 1,000 documents: once more distinct clients
 * have been seen, the oldest document is fetched again on its next use.
 */
import { generatePkceChallenge } from '@frontmcp/auth';
import { expect, MockCimdServer, test } from '@frontmcp/testing';

const CODE_CHALLENGE = generatePkceChallenge('cache-bound-verifier-1234567890123456789012345678').challenge;
const CACHE_LIMIT = 1000;
const REDIRECT_URI = 'http://localhost:3000/callback';

let cimdServer: MockCimdServer;

async function authorize(baseUrl: string, clientId: string): Promise<number> {
  const url = new URL(`${baseUrl}/oauth/authorize`);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', 'cache-bound');
  url.searchParams.set('code_challenge', CODE_CHALLENGE);
  url.searchParams.set('code_challenge_method', 'S256');
  const response = await fetch(url, { redirect: 'manual' });
  await response.arrayBuffer();
  return response.status;
}

test.describe('CIMD document cache bound', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-cimd/src/main.ts',
    project: 'demo-e2e-cimd',
  });

  test.beforeAll(async () => {
    cimdServer = new MockCimdServer({ debug: false });
    await cimdServer.start();
  });

  test.afterAll(async () => {
    await cimdServer?.stop();
  });

  test('fetches the oldest client again after the cache has seen more clients than it holds', async ({ server }) => {
    const baseUrl = server.info.baseUrl;
    const firstClient = cimdServer.registerClient({ name: 'Bound First', redirectUris: [REDIRECT_URI] });
    expect(await authorize(baseUrl, firstClient)).toBe(200);

    // Gone from its host, the document still answers from the cache.
    cimdServer.removeClient('Bound First');
    expect(await authorize(baseUrl, firstClient)).toBe(200);

    const others = Array.from({ length: CACHE_LIMIT }, (_, n) =>
      cimdServer.registerClient({ name: `Bound ${n}`, path: `bound-${n}`, redirectUris: [REDIRECT_URI] }),
    );
    for (let start = 0; start < others.length; start += 25) {
      const statuses = await Promise.all(others.slice(start, start + 25).map((id) => authorize(baseUrl, id)));
      expect(statuses.every((status) => status === 200)).toBe(true);
    }

    // The cache dropped it, so the server asks its host again and gets nothing.
    expect(await authorize(baseUrl, firstClient)).not.toBe(200);
    // A recent client is still served from the cache after its host forgets it.
    cimdServer.clear();
    expect(await authorize(baseUrl, others[others.length - 1])).toBe(200);
  }, 180_000);
});
