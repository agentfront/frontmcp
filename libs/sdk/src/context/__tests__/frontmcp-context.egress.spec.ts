/**
 * `this.fetch()` applies `fetch.egress` (#1645, BC2-028): a loopback, private, link-local or cloud metadata destination
 * is refused before anything is sent, unless the server allows it.
 */
import { EgressDeniedError } from '../../errors';
import { FrontMcpContext } from '../frontmcp-context';

const sessionArgs = { sessionId: 'egress-session', scopeId: 'egress-scope' };
const originalFetch = globalThis.fetch;
const sentUrls: string[] = [];

beforeEach(() => {
  sentUrls.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    sentUrls.push(String(input));
    return new Response('ok');
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

it.each([
  'http://127.0.0.1:8080/',
  'http://localhost/',
  'http://10.0.0.8/',
  'http://169.254.169.254/latest/meta-data/',
])('refuses %s by default, sending nothing', async (url) => {
  await expect(new FrontMcpContext(sessionArgs).fetch(url)).rejects.toBeInstanceOf(EgressDeniedError);
  expect(sentUrls).toEqual([]);
});

it('sends to a private address the server allows', async () => {
  const context = new FrontMcpContext({ ...sessionArgs, config: { egress: { allowPrivate: true } } });

  expect(await (await context.fetch('http://127.0.0.1:8080/health')).text()).toBe('ok');
  expect(sentUrls).toEqual(['http://127.0.0.1:8080/health']);
});

it('refuses a host fetch.egress.deny lists', async () => {
  const context = new FrontMcpContext({ ...sessionArgs, config: { egress: { deny: ['api.example.com'] } } });

  await expect(context.fetch('https://api.example.com/data')).rejects.toMatchObject({
    code: 'EGRESS_DENIED',
    message: 'this.fetch() refused https://api.example.com: fetch.egress.deny lists api.example.com',
  });
});
