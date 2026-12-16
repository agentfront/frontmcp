/**
 * E2E: a tenant administrator's pending WAG registry entry (`discovery: true`) activates on the first grant carrying
 * its activation value, once the platform's discovery document and keys are fetched over HTTPS (wag-tls-issuers.ts:
 * public DNS answer, pinned connection redirected to a local TLS server, test CA trusted through NODE_EXTRA_CA_CERTS);
 * then grants from it are redeemed.
 * An entry whose discovery answers 503, and one whose certificate comes from a CA the server does not trust, stay
 * pending. A server whose fetch goes through a proxy (NODE_USE_ENV_PROXY with HTTPS_PROXY) fetches nothing for a
 * pending entry: the proxy would pick the address, so the private-address check could not hold.
 * Runs on SQLite token storage, so it needs no Docker.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, type TestServer } from '@frontmcp/testing';

import {
  grant,
  mcpStatus,
  personToken,
  platformKey,
  redeemAt,
  registry,
  startServer,
  type PlatformKey,
} from './wag-registry.fixture';
import { DOWN_ISSUER, startTlsIssuers, TLS_ISSUER, UNTRUSTED_ISSUER, type TlsIssuers } from './wag-tls-issuers';

describe('WAG registry pending entry activation over HTTPS discovery', () => {
  const folder = mkdtempSync(join(tmpdir(), 'wag-registry-activation-'));
  let issuers: TlsIssuers | undefined;
  let server: TestServer | undefined;
  let key: PlatformKey;
  let rootToken: string;
  let tenantAToken: string;

  beforeAll(async () => {
    key = await platformKey();
    issuers = await startTlsIssuers(key.jwk);
    server = await startServer({ SQLITE_PATH: join(folder, 'tokens.db'), ...issuers.env });
    rootToken = await personToken('root', { roles: ['registry-admin'] });
    tenantAToken = await personToken('alice', { org: 'tenant-a' });
  }, 120000);

  afterAll(async () => {
    await server?.stop();
    await issuers?.stop();
    rmSync(folder, { recursive: true, force: true });
  });

  /** Add a pending entry as the tenant-A administrator; its activation value. */
  async function addPending(id: string, issuer: string): Promise<string> {
    const added = await registry(server, tenantAToken, { op: 'add', entry: { id, issuer, discovery: true } });
    expect(added.result).toMatchObject({ entry: { id, status: 'pending', tenant: 'tenant-a' } });
    return String((added.result as { activationValue?: unknown }).activationValue);
  }

  async function statusOf(id: string): Promise<unknown> {
    return (await registry(server, rootToken, { op: 'get', id })).result?.['status'];
  }

  it('activates on a grant with the activation value once discovery answers over HTTPS, then redeems grants', async () => {
    const activationValue = await addPending('tls-platform', TLS_ISSUER);

    const pending = await redeemAt(server, await grant(key, { iss: TLS_ISSUER }));
    expect(pending.status).toBe(400);
    expect(String(pending.body['error_description'])).toContain('awaits approval');
    // A pending entry fetches no keys for a grant without its activation value
    expect(issuers?.requests).toEqual([]);

    // A grant with the value that is refused after verification leaves the entry pending
    const unproven = await redeemAt(
      server,
      await grant(key, {
        iss: TLS_ISSUER,
        aud_tenant: activationValue,
        cnf: { jkt: 'a-key-the-request-did-not-prove' },
      }),
    );
    expect(unproven.status).toBe(400);
    expect(await statusOf('tls-platform')).toBe('pending');

    const activated = await redeemAt(server, await grant(key, { iss: TLS_ISSUER, aud_tenant: activationValue }));
    expect(activated.status).toBe(200);
    // Every handshake came through the redirect of the pinned connection, with the hostname as SNI
    expect(new Set(issuers?.handshakes)).toEqual(new Set(['wip-tls.wag-registry.example.test']));
    expect(issuers?.requests).toEqual([`${TLS_ISSUER}/.well-known/openid-configuration`, `${TLS_ISSUER}/jwks`]);
    expect(await registry(server, rootToken, { op: 'get', id: 'tls-platform' })).toMatchObject({
      result: { status: 'active', requiresActivationAudTenant: true, tenant: 'tenant-a' },
    });
    const token = String(activated.body['access_token']);
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    expect(claims).toMatchObject({ sub: 'wag:tls-platform:agent-7', org: 'tenant-a', wag: { entry: 'tls-platform' } });
    expect(await mcpStatus(server, token)).toBe(200);

    const next = await redeemAt(server, await grant(key, { iss: TLS_ISSUER, aud_tenant: activationValue }));
    expect(next.status).toBe(200);
    const withoutValue = await redeemAt(server, await grant(key, { iss: TLS_ISSUER }));
    expect(withoutValue.status).toBe(400);
    expect(withoutValue.body['error']).toBe('invalid_grant');
  });

  it.each([
    ['whose discovery answers 503', 'down-platform', DOWN_ISSUER],
    ['under a certificate from a CA the server does not trust', 'untrusted-platform', UNTRUSTED_ISSUER],
  ])('keeps an entry %s pending and refuses its grants', async (_case, id, issuer) => {
    const activationValue = await addPending(id, issuer);

    const withValue = await redeemAt(server, await grant(key, { iss: issuer, aud_tenant: activationValue }));
    expect(withValue.status).toBe(503);
    expect(withValue.body['error']).toBe('temporarily_unavailable');
    expect(issuers?.handshakes).toContain(new URL(issuer).hostname);
    expect(await statusOf(id)).toBe('pending');

    const withoutValue = await redeemAt(server, await grant(key, { iss: issuer }));
    expect(withoutValue.status).toBe(400);
    expect(String(withoutValue.body['error_description'])).toContain('awaits approval');
    expect(await statusOf(id)).toBe('pending');
  });

  it('never let the untrusted platform answer, and reached the down one', () => {
    const hosts = (issuers?.requests ?? []).map((url) => new URL(url).origin);
    expect(hosts).not.toContain(UNTRUSTED_ISSUER);
    expect(hosts).toContain(DOWN_ISSUER);
  });
});

describe('WAG registry pending entry on a server whose fetch goes through a proxy', () => {
  const folder = mkdtempSync(join(tmpdir(), 'wag-registry-proxy-'));
  let issuers: TlsIssuers | undefined;
  let server: TestServer | undefined;
  let proxy: Server | undefined;
  let key: PlatformKey;
  const proxyRequests: string[] = [];

  beforeAll(async () => {
    key = await platformKey();
    issuers = await startTlsIssuers(key.jwk);
    proxy = createServer((request, response) => {
      proxyRequests.push(`${request.method} ${request.url}`);
      response.writeHead(502).end();
    });
    proxy.on('connect', (request, socket) => {
      proxyRequests.push(`CONNECT ${request.url}`);
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    await new Promise<void>((resolve) => proxy?.listen(0, '127.0.0.1', resolve));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    server = await startServer({
      SQLITE_PATH: join(folder, 'tokens.db'),
      ...issuers.env,
      NODE_USE_ENV_PROXY: '1',
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: '127.0.0.1,localhost',
    });
  }, 120000);

  afterAll(async () => {
    await server?.stop();
    await issuers?.stop();
    await new Promise((resolve) => proxy?.close(resolve));
    rmSync(folder, { recursive: true, force: true });
  });

  it('refuses the activation grant with 503, keeps the entry pending, and sends nothing through the proxy', async () => {
    const tenantAToken = await personToken('alice', { org: 'tenant-a' });
    const rootToken = await personToken('root', { roles: ['registry-admin'] });
    const added = await registry(server, tenantAToken, {
      op: 'add',
      entry: { id: 'proxied-platform', issuer: TLS_ISSUER, discovery: true },
    });
    const activationValue = String((added.result as { activationValue?: unknown }).activationValue);

    const answer = await redeemAt(server, await grant(key, { iss: TLS_ISSUER, aud_tenant: activationValue }));
    expect(answer.status).toBe(503);
    expect(answer.body['error']).toBe('temporarily_unavailable');
    expect(proxyRequests).toEqual([]);
    expect(issuers?.handshakes).toEqual([]);
    expect((await registry(server, rootToken, { op: 'get', id: 'proxied-platform' })).result?.['status']).toBe(
      'pending',
    );
  });
});
