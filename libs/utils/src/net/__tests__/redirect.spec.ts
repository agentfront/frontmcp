import { fetchWithoutRedirect, isRedirectResponse } from '../redirect';

describe('isRedirectResponse', () => {
  it.each([301, 302, 303, 307, 308, 399])('treats status %s as a redirect', (status) => {
    expect(isRedirectResponse({ status })).toBe(true);
  });

  it('treats an opaque redirect (status 0) as a redirect', () => {
    expect(isRedirectResponse({ status: 0, type: 'opaqueredirect' })).toBe(true);
  });

  it.each([
    [{ status: 200 }],
    [{ status: 299 }],
    [{ status: 400 }],
    [{ status: 0, type: 'error' as const }],
    [{ status: 200, type: 'basic' as const }],
  ])('does not treat %p as a redirect', (response) => {
    expect(isRedirectResponse(response)).toBe(false);
  });
});

describe('fetchWithoutRedirect', () => {
  const url = 'https://api.example.com/token';
  const answering = (response: Response) => jest.fn(async (_url: unknown, _init?: RequestInit) => response);

  it('returns an answer that is no redirect, refused or not', async () => {
    const send = answering(Response.json({ error: 'invalid_request' }, { status: 400 }));
    const response = await fetchWithoutRedirect(url, { method: 'POST', body: 'a=1' }, send as typeof fetch);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_request' });
    expect(send).toHaveBeenCalledWith(url, { method: 'POST', body: 'a=1', redirect: 'manual' });
  });

  it('fails on a redirect, and gives its body up', async () => {
    const cancel = jest.fn();
    const body = new ReadableStream({ cancel });
    const send = answering(new Response(body, { status: 307, headers: { location: '/other' } }));
    await expect(fetchWithoutRedirect(url, {}, send as typeof fetch)).rejects.toThrow(
      'the server answered with a redirect (HTTP 307), which is not followed',
    );
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends with the global fetch unless it is given another one', async () => {
    const send = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    expect(await (await fetchWithoutRedirect(url, {})).text()).toBe('ok');
    expect(send).toHaveBeenCalledWith(url, { redirect: 'manual' });
    send.mockRestore();
  });
});
