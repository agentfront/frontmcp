/**
 * E2E: the auth store Durable Object with more entries than it reads at once, on the storage of the local Workers
 * runtime (Miniflare on 127.0.0.1).
 */
import { Miniflare } from 'miniflare';

import { bundleWorker } from '../helpers/bundle-worker';

const WORKER = `
  import { AuthStoreDurableObject, DurableObjectStorageClient } from '@frontmcp/edge';

  export class AuthStore extends AuthStoreDurableObject {
    async fetch(request) {
      if (!request.url.endsWith('/clean-up')) return super.fetch(request);
      await this.alarm();
      return new Response('done');
    }
  }
  export default {
    async fetch(request, env) {
      const client = new DurableObjectStorageClient('AUTH_STORE', () => env);
      const store = env.AUTH_STORE.get(env.AUTH_STORE.idFromName('frontmcp-auth-store'));
      const rows = (name, options) => Array.from({ length: 230 }, (_, row) => ({ key: name + row, value: 'row', options }));
      await client.mset([...rows('code:', { ttlSeconds: 1 }), ...rows('refresh:', { ttlSeconds: 3600 })]);
      const listed = [await client.count('code:*'), await client.count('refresh:*'), await client.count()];
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      const cleanUps = [];
      for (let page = 0; page < 5; page++) {
        await store.fetch('https://store.example/clean-up');
        cleanUps.push(await client.exists('refresh:0'));
      }
      return Response.json({ listed, cleanUps, left: await client.count() });
    },
  };
`;

describe('auth store Durable Object with several pages of entries', () => {
  let runtime: Miniflare;

  beforeAll(async () => {
    runtime = new Miniflare({
      host: '127.0.0.1',
      port: 0,
      cf: false,
      modules: [{ type: 'ESModule', path: 'worker.js', contents: await bundleWorker(WORKER) }],
      compatibilityDate: '2024-11-11',
      compatibilityFlags: ['nodejs_compat', 'nodejs_compat_populate_process_env'],
      durableObjects: { AUTH_STORE: 'AuthStore' },
    });
  });

  afterAll(() => runtime.dispose());

  it('lists every entry, and drops the expired ones while the others stay', async () => {
    const answer = await runtime.dispatchFetch('http://worker.example/');

    expect(await answer.json()).toEqual({
      listed: [230, 230, 460],
      cleanUps: [true, true, true, true, true],
      left: 230,
    });
  });
});
