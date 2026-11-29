import { fetchWithinOrigin, isRedirect } from '../same-origin-fetch.utils';

interface SentRequest {
  url: string;
  method: string;
  body: unknown;
  redirect: RequestRedirect | undefined;
}

/** A `fetch` that answers each URL from `answers`, and records what it was sent. */
function fakeFetch(answers: Record<string, () => Response>) {
  const sent: SentRequest[] = [];
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, method: init?.method ?? 'GET', body: init?.body, redirect: init?.redirect });
    return answers[url]?.() ?? new Response('missing', { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, sent };
}

const redirectTo = (status: number, location: string) => () => new Response(null, { status, headers: { location } });

describe('fetchWithinOrigin', () => {
  it('follows a redirect within the origin with the same method and body on 307 and 308', async () => {
    const { fetchImpl, sent } = fakeFetch({
      'https://api.example.com/mcp': redirectTo(307, '/mcp/'),
      'https://api.example.com/mcp/': redirectTo(308, 'https://api.example.com/v2/mcp'),
      'https://api.example.com/v2/mcp': () => new Response('ok'),
    });

    const response = await fetchWithinOrigin('https://api.example.com/mcp', { method: 'POST', body: '{}' }, fetchImpl);

    expect(await response.text()).toBe('ok');
    expect(sent.map((request) => [request.url, request.method, request.body])).toEqual([
      ['https://api.example.com/mcp', 'POST', '{}'],
      ['https://api.example.com/mcp/', 'POST', '{}'],
      ['https://api.example.com/v2/mcp', 'POST', '{}'],
    ]);
    expect(sent.every((request) => request.redirect === 'manual')).toBe(true);
  });

  it('follows any redirect within the origin for a GET', async () => {
    const { fetchImpl, sent } = fakeFetch({
      'https://api.example.com/meta': redirectTo(302, '/meta.json'),
      'https://api.example.com/meta.json': () => new Response('{}'),
    });

    const response = await fetchWithinOrigin('https://api.example.com/meta', {}, fetchImpl);

    expect(response.status).toBe(200);
    expect(sent).toHaveLength(2);
  });

  it('returns a redirect to another origin as it came, without sending anything there', async () => {
    const { fetchImpl, sent } = fakeFetch({
      'https://api.example.com/mcp': redirectTo(307, 'https://other.example.com/mcp'),
    });

    const response = await fetchWithinOrigin('https://api.example.com/mcp', { method: 'POST', body: '{}' }, fetchImpl);

    expect(response.status).toBe(307);
    expect(isRedirect(response)).toBe(true);
    expect(sent.map((request) => request.url)).toEqual(['https://api.example.com/mcp']);
  });

  it('follows a redirect to the https form of the address on default ports', async () => {
    const { fetchImpl, sent } = fakeFetch({
      'http://api.example.com/a': redirectTo(301, 'https://api.example.com/a'),
      'https://api.example.com/a': () => new Response('ok'),
    });

    expect((await fetchWithinOrigin('http://api.example.com/a', {}, fetchImpl)).status).toBe(200);
    expect(sent).toHaveLength(2);
  });

  it('treats plain http, another port and added credentials as another origin', async () => {
    const { fetchImpl, sent } = fakeFetch({
      'https://api.example.com/a': redirectTo(301, 'http://api.example.com/a'),
      'https://api.example.com/b': redirectTo(301, 'https://api.example.com:8443/b'),
      'https://api.example.com/c': redirectTo(301, 'https://user:pass@api.example.com/c'),
    });

    expect((await fetchWithinOrigin('https://api.example.com/a', {}, fetchImpl)).status).toBe(301);
    expect((await fetchWithinOrigin('https://api.example.com/b', {}, fetchImpl)).status).toBe(301);
    expect((await fetchWithinOrigin('https://api.example.com/c', {}, fetchImpl)).status).toBe(301);
    expect(sent).toHaveLength(3);
  });

  it('does not turn a POST into a GET: a 302 for a POST is returned unfollowed', async () => {
    const { fetchImpl, sent } = fakeFetch({ 'https://api.example.com/mcp': redirectTo(302, '/elsewhere') });

    const response = await fetchWithinOrigin('https://api.example.com/mcp', { method: 'POST', body: '{}' }, fetchImpl);

    expect(response.status).toBe(302);
    expect(sent).toHaveLength(1);
  });

  it('stops after five redirects', async () => {
    const { fetchImpl, sent } = fakeFetch({ 'https://api.example.com/loop': redirectTo(307, '/loop') });

    const response = await fetchWithinOrigin('https://api.example.com/loop', {}, fetchImpl);

    expect(response.status).toBe(307);
    expect(sent).toHaveLength(6);
  });

  it('returns any other answer unchanged', async () => {
    const { fetchImpl } = fakeFetch({ 'https://api.example.com/x': () => new Response('gone', { status: 410 }) });

    const response = await fetchWithinOrigin('https://api.example.com/x', {}, fetchImpl);

    expect(response.status).toBe(410);
    expect(isRedirect(response)).toBe(false);
  });
});
