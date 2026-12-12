/**
 * E2E: remote mode's `dcr` in production. Registration is on, needs the initial access token, takes only the
 * allowlisted redirect URIs, and is limited per client IP; the AS metadata advertises it.
 */
import { expect, test } from '@frontmcp/testing';

const REGISTRATION_TOKEN = 'remote-dcr-e2e-registration-token';
const ALLOWED = 'https://client.example.com/callback';

test.describe('remote mode dcr in production', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote-proxy/src/main.ts',
    project: 'demo-e2e-remote-proxy',
    env: {
      JWT_SECRET: 'remote-proxy-e2e-shared-secret-0123456789',
      NODE_ENV: 'production',
      UPSTREAM_ENDPOINTS: 'appended',
      REMOTE_DCR: '1',
      REMOTE_DCR_TOKEN: REGISTRATION_TOKEN,
      MCP_SESSION_SECRET: 'remote-dcr-e2e-session-secret-0123456789abcdef',
    },
  });

  test('advertises registration, and applies the token, the allowlist and the rate limit', async ({ server }) => {
    // The limit counts per client IP: `localhost` can reach the server over ::1 or 127.0.0.1, two separate callers.
    const baseUrl = server.info.baseUrl.replace('//localhost:', '//127.0.0.1:');
    const metadata = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
    expect(((await metadata.json()) as { registration_endpoint?: string }).registration_endpoint).toMatch(
      /\/oauth\/register$/,
    );

    const register = (redirectUri: string, token?: string) =>
      fetch(`${baseUrl}/oauth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
        body: JSON.stringify({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' }),
      });

    expect((await register(ALLOWED)).status).toBe(401);
    const accepted = await register(ALLOWED, REGISTRATION_TOKEN);
    expect(accepted.status).toBe(201);
    expect(((await accepted.json()) as { client_id?: string }).client_id).toEqual(expect.any(String));
    expect((await register('https://elsewhere.example.com/callback', REGISTRATION_TOKEN)).status).toBe(400);

    const limited = await register(ALLOWED, REGISTRATION_TOKEN);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
