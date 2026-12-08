/**
 * CORS preflights on both hosts are answered by the `http:request` flow's `answerPreflight` stage (#1842): an allowed
 * origin gets the CORS headers, a refused one none, and a hook sees every preflight and allows a tenant origin.
 */
import { expect, TestServer } from '@frontmcp/testing';

const SERVER = 'npx tsx apps/e2e/demo-e2e-host-express/src/main-cors.ts';

describe.each([
  ['the Express host', 'express'],
  ['the built-in node:http host', 'node'],
])('CORS preflights on %s', (_name, host) => {
  let server: TestServer;

  beforeAll(async () => {
    server = await TestServer.start({
      command: SERVER,
      project: 'demo-e2e-host-express',
      env: { CORS_HOST: host },
      startupTimeout: 60_000,
    });
  }, 90_000);

  afterAll(async () => {
    await server?.stop();
  });

  const preflight = (path: string, origin: string) =>
    fetch(`${server.info.baseUrl}${path}`, {
      method: 'OPTIONS',
      headers: {
        origin,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type, mcp-session-id',
      },
    });

  it('answers an allowed origin with 204 and the CORS headers', async () => {
    const response = await preflight('/', 'https://app.example');

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(response.headers.get('access-control-allow-methods')).toBe('GET,HEAD,PUT,PATCH,POST,DELETE');
    expect(response.headers.get('access-control-allow-headers')).toBe('content-type, mcp-session-id');
    expect(response.headers.get('access-control-max-age')).toBe('60');
    expect(response.headers.get('vary')).toBe('Origin, Access-Control-Request-Headers');
    expect(response.headers.get('x-preflight-seen')).toBe('yes');
  });

  it('answers a refused origin with 204 and no Access-Control headers', async () => {
    const response = await preflight('/', 'https://evil.example');

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('access-control-allow-methods')).toBeNull();
    expect(response.headers.get('x-preflight-seen')).toBe('yes');
  });

  it('sends the answer a hook changed, for an origin only the hook allows', async () => {
    const response = await preflight('/', 'https://tenant.example');

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://tenant.example');
    expect(response.headers.get('access-control-allow-methods')).toBe('POST');
  });

  it('answers a preflight on a custom route from the same stage', async () => {
    const response = await preflight('/express/visit', 'https://app.example');

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(response.headers.get('x-preflight-seen')).toBe('yes');
  });

  it('keeps the CORS headers of an actual request', async () => {
    const response = await fetch(`${server.info.baseUrl}/healthz`, { headers: { origin: 'https://app.example' } });

    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe('https://app.example');
  });
});
