import { fetchPackage } from '../package-address';

const REGISTRY = 'https://npm.corp.example';
const MIRROR = 'https://mirror.corp.example';

describe('fetchPackage()', () => {
  const realFetch = globalThis.fetch;
  const environment = process.env['NODE_ENV'];
  /** Where each address redirects to; any other address answers `package`. */
  let redirects: Record<string, string>;
  let requests: Array<{ url: string; authorization: string | null; redirect: RequestRedirect }>;

  beforeEach(() => {
    process.env['NODE_ENV'] = 'production';
    redirects = {};
    requests = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { url, headers, redirect } = new Request(input, init);
      requests.push({ url, authorization: headers.get('authorization'), redirect });
      const location = redirects[url];
      return location ? new Response('moved', { status: 302, headers: { location } }) : new Response('package');
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env['NODE_ENV'] = environment;
  });

  const load = () => fetchPackage(`${REGISTRY}/tools`, { headers: { Authorization: 'Bearer registry-token' } });

  it('follows a redirect in production, and sends the token only to the first server', async () => {
    redirects = { [`${REGISTRY}/tools`]: '/npm/tools', [`${REGISTRY}/npm/tools`]: `${MIRROR}/tools` };

    expect(await (await load()).text()).toBe('package');
    expect(requests).toEqual([
      { url: `${REGISTRY}/tools`, authorization: 'Bearer registry-token', redirect: 'manual' },
      { url: `${REGISTRY}/npm/tools`, authorization: 'Bearer registry-token', redirect: 'manual' },
      { url: `${MIRROR}/tools`, authorization: null, redirect: 'manual' },
    ]);
  });

  it('follows a redirect in production to https, or to http on a loopback address', async () => {
    redirects = { [`${REGISTRY}/tools`]: 'http://127.0.0.1:4873/tools' };
    expect((await load()).status).toBe(200);

    redirects = { [`${REGISTRY}/tools`]: 'http://mirror.corp.example/tools' };
    await expect(load()).rejects.toMatchObject({
      code: 'PACKAGE_LOADER_NOT_HTTPS',
      message: expect.stringContaining(
        'The address https://npm.corp.example redirects to is http://mirror.corp.example: a package is loaded over https',
      ),
    });
    expect(requests.map(({ url }) => url)).not.toContain('http://mirror.corp.example/tools');
  });

  it('stops at a redirect without an end', async () => {
    redirects = { [`${REGISTRY}/tools`]: `${REGISTRY}/tools` };

    await expect(load()).rejects.toThrow('more than 20 redirects');
    expect(requests).toHaveLength(21);
  });

  it('leaves redirects to fetch outside production', async () => {
    process.env['NODE_ENV'] = 'development';

    await load();

    expect(requests).toEqual([
      { url: `${REGISTRY}/tools`, authorization: 'Bearer registry-token', redirect: 'follow' },
    ]);
  });
});
