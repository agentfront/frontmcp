/**
 * E2E: the forwarded headers a trusted proxy sends (FRONTMCP_TRUST_PROXY) name the scheme and host of the addresses
 * the authorization server metadata advertises only when they are a scheme and a host: an X-Forwarded-Proto other than
 * `http` or `https`, or an X-Forwarded-Host that holds a URL delimiter, is not used.
 */
import * as http from 'node:http';
import { createServer } from 'node:net';

import { expect, TestServer } from '@frontmcp/testing';

const ENTRY = 'npx tsx apps/e2e/demo-e2e-local-auth/src/main.named.ts';
const DESK = 'desk.example.com';
const METADATA_FIELDS = ['issuer', 'authorization_endpoint', 'token_endpoint'] as const;

/** A port no process listens on now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** GET the authorization server metadata from `server`'s port with exactly these headers. */
function metadataWith(
  server: TestServer,
  headers: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: '127.0.0.1',
        port: server.info.port,
        path: '/.well-known/oauth-authorization-server',
        method: 'GET',
        headers: { accept: 'application/json', ...headers },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (text += chunk));
        response.on('end', () => {
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // Not JSON: the status says what happened
          }
          resolve({ status: response.statusCode ?? 0, body });
        });
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    request.end();
  });
}

describe('local auth behind a trusted proxy: forwarded scheme and host', () => {
  let server: TestServer;

  beforeAll(async () => {
    const port = await freePort();
    server = await TestServer.start({
      command: ENTRY,
      project: 'demo-e2e-local-auth',
      port,
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        SERVER_NAME: 'Desk',
        JWT_SECRET: 'forwarded-headers-e2e-0123456789abcdef',
        FRONTMCP_TRUST_PROXY: 'true',
        FRONTMCP_ALLOWED_HOSTS: `${DESK},localhost:${port}`,
      },
    });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
  });

  it('advertises the forwarded https scheme on the request host', async () => {
    const { status, body } = await metadataWith(server, { host: DESK, 'x-forwarded-proto': 'https' });

    expect(status).toBe(200);
    for (const field of METADATA_FIELDS) {
      expect(new URL(String(body[field])).origin).toBe(`https://${DESK}`);
    }
  });

  it.each([
    ['an X-Forwarded-Proto that holds a URL', 'https://other.example/#'],
    ['an X-Forwarded-Proto that is not http or https', 'javascript'],
  ])('keeps the advertised addresses on the request host with %s', async (_name, proto) => {
    const { status, body } = await metadataWith(server, { host: DESK, 'x-forwarded-proto': proto });

    expect(status).toBe(200);
    for (const field of METADATA_FIELDS) {
      expect(new URL(String(body[field])).origin).toBe(`http://${DESK}`);
    }
  });

  it.each([
    ['holds a path', 'other.example/#'],
    ['holds credentials', `${DESK}@other.example`],
  ])('never advertises another host when the X-Forwarded-Host %s', async (_name, forwardedHost) => {
    const { status, body } = await metadataWith(server, { host: DESK, 'x-forwarded-host': forwardedHost });

    // The Host check refuses a forwarded host it does not list; were it answered, the request host would be kept
    expect([200, 403]).toContain(status);
    if (status === 200) {
      for (const field of METADATA_FIELDS) expect(new URL(String(body[field])).host).toBe(DESK);
    }
  });
});
