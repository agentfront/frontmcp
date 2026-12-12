/**
 * A provider's `onRevoke` on a real local-mode server with a SQLite vault (#1674): `revoke()`, `revokeAll()` and
 * `deleteUser()` call a fake RFC 7009 revocation endpoint before the vault deletes its copy, a failure is reported and
 * the copy deleted unless `strictRevoke` is set, `revokeAll()` finds a credential only the vault's index lists, and a
 * credential only the credential source keeps (a named connection it lists included) is revoked upstream too, when the
 * source can delete it; a source that cannot delete one it keeps refuses the revocation or the user deletion. A source
 * that rotates its own credentials deletes one only while it keeps the credential revoked upstream (`deleteIf()`).
 */
import * as fs from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';

import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import {
  ARCHIVE_SOURCE_TOKEN,
  ARCHIVE_VAULT_TOKEN,
  CRM_REFRESH_TOKEN,
  DRIVE_ROTATED_TOKEN,
  DRIVE_SOURCE_TOKEN,
  LEDGER_TOKEN,
  MAIL_WORK_SOURCE_TOKEN,
  NOTES_SOURCE_TOKEN,
  SHEETS_SOURCE_TOKEN,
  WIKI_TOKEN,
} from '../src/apps/upstream-revoke';
import { signInWithApiKey } from './sign-in';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-local-auth/src/main.upstream-revoke.ts';

interface Revocation {
  token: string;
  token_type_hint: string;
  provider: string;
  reason: string;
}

/** A revocation endpoint that keeps every request, and refuses the tokens in `refused` with 503. */
async function startRevocationEndpoint(
  refused: Set<string>,
): Promise<{ url: string; received: Revocation[]; close: () => Promise<void> }> {
  const received: Revocation[] = [];
  const server: Server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const revocation = Object.fromEntries(new URLSearchParams(body)) as unknown as Revocation;
      received.push(revocation);
      response.writeHead(refused.has(revocation.token) ? 503 : 200).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/revoke`,
    received,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** What a tool returned, read from its text content. */
function structured<T>(result: { raw: { content?: unknown } }): T {
  const [first] = (result.raw.content ?? []) as Array<{ text?: string }>;
  return JSON.parse(first?.text ?? 'null') as T;
}

describe('onRevoke and the vault index on a real server', () => {
  const refused = new Set([LEDGER_TOKEN, WIKI_TOKEN]);
  let endpoint: Awaited<ReturnType<typeof startRevocationEndpoint>>;
  let server: TestServer;
  let client: McpTestClient;
  let dir: string;

  beforeAll(async () => {
    endpoint = await startRevocationEndpoint(refused);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-revoke-e2e-'));
    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        REVOCATION_URL: endpoint.url,
        VAULT_SQLITE_PATH: path.join(dir, 'vault.sqlite'),
        VAULT_SECRET: 'upstream-revoke-e2e-vault-secret',
      },
    });
    const baseUrl = server.info.baseUrl;
    const token = await signInWithApiKey(baseUrl, {
      clientId: 'local-upstream-revoke-client',
      redirectUri: 'http://127.0.0.1:9884/callback',
      apiKey: 'sk-test-alice',
    });
    client = await McpTestClient.create({ baseUrl, transport: 'streamable-http', auth: { token } }).buildAndConnect();
  }, 120000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
    await endpoint?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    endpoint.received.length = 0;
  });

  it('keeps a credential the source rotated while it was revoked, and revokes it upstream on the next call', async () => {
    const first = await client.tools.call('revoke-one', { provider: 'drive' });

    expect(first).toBeError();
    expect(JSON.stringify(first.raw)).not.toContain(DRIVE_ROTATED_TOKEN);

    const second = await client.tools.call('revoke-one', { provider: 'drive' });

    expect(structured(second)).toEqual({ revoked: 'drive', stillKept: false });
    expect(endpoint.received.map(({ token, provider }) => [provider, token])).toEqual([
      ['drive', DRIVE_SOURCE_TOKEN],
      ['drive', DRIVE_ROTATED_TOKEN],
    ]);
  });

  it('keeps a credential the source could not read while it was revoked, and revokes it once the source answers', async () => {
    expect(await client.tools.call('fail-source-reads', { providers: ['sheets'] })).toBeSuccessful();

    expect(await client.tools.call('revoke-one', { provider: 'sheets' })).toBeError();
    expect(endpoint.received).toEqual([]);

    expect(await client.tools.call('fail-source-reads', { providers: [] })).toBeSuccessful();
    const second = await client.tools.call('revoke-one', { provider: 'sheets' });

    expect(structured(second)).toEqual({ revoked: 'sheets', stillKept: false });
    expect(endpoint.received.map(({ token, provider }) => [provider, token])).toEqual([
      ['sheets', SHEETS_SOURCE_TOKEN],
    ]);
  });

  it("revokes the source's credential upstream even when the vault's older copy is refused (strictRevoke)", async () => {
    refused.add(ARCHIVE_VAULT_TOKEN);
    expect(await client.tools.call('connect-archive', {})).toBeSuccessful();

    expect(await client.tools.call('revoke-one', { provider: 'archive' })).toBeError();
    expect(endpoint.received.map(({ token }) => token).sort()).toEqual(
      [ARCHIVE_SOURCE_TOKEN, ARCHIVE_VAULT_TOKEN].sort(),
    );

    refused.delete(ARCHIVE_VAULT_TOKEN);
    const second = await client.tools.call('revoke-one', { provider: 'archive' });

    expect(structured(second)).toEqual({ revoked: 'archive', stillKept: false });
  });

  it('revokes upstream a credential only the credential source keeps', async () => {
    const result = await client.tools.call('revoke-one', { provider: 'notes' });

    expect(structured(result)).toEqual({ revoked: 'notes', stillKept: false });
    expect(endpoint.received).toEqual([
      { token: NOTES_SOURCE_TOKEN, token_type_hint: 'refresh_token', provider: 'notes', reason: 'revoke' },
    ]);
  });

  it('revokes all, revoking upstream a connection only the credential source keeps and lists', async () => {
    const result = await client.tools.call('revoke-all', {});

    expect(result).toBeSuccessful();
    expect(endpoint.received).toEqual([
      { token: MAIL_WORK_SOURCE_TOKEN, token_type_hint: 'refresh_token', provider: 'mail', reason: 'revoke-all' },
    ]);
  });

  it('revokes one credential upstream, then deletes it', async () => {
    expect(await client.tools.call('connect-all', {})).toBeSuccessful();

    const result = await client.tools.call('revoke-one', { provider: 'crm' });

    expect(result).toBeSuccessful();
    expect(structured(result)).toEqual({ revoked: 'crm', stillKept: false });
    expect(endpoint.received).toEqual([
      { token: CRM_REFRESH_TOKEN, token_type_hint: 'refresh_token', provider: 'crm', reason: 'revoke' },
    ]);
  });

  it('deletes a credential whose onRevoke failed, and logs the failure without the token', async () => {
    const result = await client.tools.call('revoke-one', { provider: 'wiki' });

    expect(structured(result)).toEqual({ revoked: 'wiki', stillKept: false });
    expect(endpoint.received.map(({ provider }) => provider)).toEqual(['wiki']);
    const logs = server.getLogs().join('\n');
    expect(logs).toContain('The credential of auth provider "wiki" could not be revoked upstream');
    expect(logs).toContain('"type":"revoke-error","providers":["wiki"],"outcome":"failure","reason":"revoke"');
    expect(logs).not.toContain(WIKI_TOKEN);
  });

  it('keeps a strictRevoke credential whose onRevoke failed, and answers the failure with an error ID', async () => {
    const result = await client.tools.call('revoke-one', { provider: 'ledger' });

    expect(result).toBeError();
    const meta = result.raw._meta as { code?: string; errorId?: string };
    expect(meta.code).toBe('CREDENTIAL_PROVIDER_FAILED');
    expect(result).toHaveTextContent(
      `The credential of auth provider "ledger" could not be revoked upstream (error ID: ${meta.errorId})`,
    );
    expect(JSON.stringify(result.raw)).not.toContain(LEDGER_TOKEN);
    expect(structured<{ kept: string[] }>(await client.tools.call('kept', {})).kept).toContain('ledger');
  });

  it('revokes all, finding a credential no registered provider names through the index', async () => {
    refused.delete(LEDGER_TOKEN);
    expect(await client.tools.call('connect-all', {})).toBeSuccessful();

    const result = await client.tools.call('revoke-all', {});

    expect(structured(result)).toEqual({ revoked: ['crm', 'jira', 'ledger', 'retired', 'wiki'] });
    expect(endpoint.received.map(({ provider, reason }) => [provider, reason]).sort()).toEqual([
      ['crm', 'revoke-all'],
      ['ledger', 'revoke-all'],
      ['wiki', 'revoke-all'],
    ]);
    expect(structured<{ kept: string[] }>(await client.tools.call('kept', {})).kept).toEqual([]);
    expect(fs.existsSync(path.join(dir, 'vault.sqlite'))).toBe(true);
  });

  it("deletes a user's credentials, revoking them upstream first", async () => {
    expect(await client.tools.call('connect-all', {})).toBeSuccessful();

    const result = await client.tools.call('delete-me', {});

    expect(structured(result)).toEqual({ deleted: ['crm', 'jira', 'ledger', 'retired', 'wiki'] });
    expect(endpoint.received.map(({ provider, reason }) => [provider, reason]).sort()).toEqual([
      ['crm', 'user-deleted'],
      ['ledger', 'user-deleted'],
      ['wiki', 'user-deleted'],
    ]);
  });
});

describe('onRevoke with a credential source that has no delete()', () => {
  let endpoint: Awaited<ReturnType<typeof startRevocationEndpoint>>;
  let server: TestServer;
  let client: McpTestClient;
  let dir: string;

  beforeAll(async () => {
    endpoint = await startRevocationEndpoint(new Set());
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-revoke-read-only-e2e-'));
    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        REVOCATION_URL: endpoint.url,
        VAULT_SQLITE_PATH: path.join(dir, 'vault.sqlite'),
        VAULT_SECRET: 'upstream-revoke-e2e-vault-secret',
        READ_ONLY_SOURCE: '1',
      },
    });
    const baseUrl = server.info.baseUrl;
    const token = await signInWithApiKey(baseUrl, {
      clientId: 'local-upstream-revoke-client',
      redirectUri: 'http://127.0.0.1:9884/callback',
      apiKey: 'sk-test-alice',
    });
    client = await McpTestClient.create({ baseUrl, transport: 'streamable-http', auth: { token } }).buildAndConnect();
  }, 120000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
    await endpoint?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['revoke()', 'revoke-one', { provider: 'notes' }],
    ['revokeAll()', 'revoke-all', {}],
  ])('refuses %s of a credential only the source keeps without revoking it upstream', async (_call, tool, args) => {
    const result = await client.tools.call(tool, args);

    expect(result).toBeError();
    expect((result.raw._meta as { code?: string }).code).toBe('CREDENTIAL_CHANGE_REFUSED');
    expect(endpoint.received).toEqual([]);
  });

  it('refuses revoke() of an expired credential with a refresh token only the source keeps', async () => {
    const result = await client.tools.call('revoke-one', { provider: 'billing' });

    expect(result).toBeError();
    expect((result.raw._meta as { code?: string }).code).toBe('CREDENTIAL_CHANGE_REFUSED');
    expect(endpoint.received).toEqual([]);
  });

  it('refuses deleteUser() while a source without deleteUser() keeps a connection it lists', async () => {
    const result = await client.tools.call('delete-me', {});

    expect(result).toBeError();
    expect((result.raw._meta as { code?: string }).code).toBe('CREDENTIAL_CHANGE_REFUSED');
    expect(endpoint.received).toEqual([]);
  });
});

describe('onRevoke with a credential source that has deleteIf() and no listConnections()', () => {
  let endpoint: Awaited<ReturnType<typeof startRevocationEndpoint>>;
  let server: TestServer;
  let client: McpTestClient;
  let dir: string;

  beforeAll(async () => {
    endpoint = await startRevocationEndpoint(new Set());
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upstream-revoke-unlisted-e2e-'));
    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-local-auth',
      startupTimeout: 60000,
      debug: process.env['DEBUG'] === '1',
      env: {
        REVOCATION_URL: endpoint.url,
        VAULT_SQLITE_PATH: path.join(dir, 'vault.sqlite'),
        VAULT_SECRET: 'upstream-revoke-e2e-vault-secret',
        UNLISTED_SOURCE: '1',
      },
    });
    const baseUrl = server.info.baseUrl;
    const token = await signInWithApiKey(baseUrl, {
      clientId: 'local-upstream-revoke-client',
      redirectUri: 'http://127.0.0.1:9884/callback',
      apiKey: 'sk-test-alice',
    });
    client = await McpTestClient.create({ baseUrl, transport: 'streamable-http', auth: { token } }).buildAndConnect();
  }, 120000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
    await endpoint?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses revokeAll() of a provider with connections before revoking anything upstream', async () => {
    const result = await client.tools.call('revoke-all', {});

    expect(result).toBeError();
    expect((result.raw._meta as { code?: string }).code).toBe('CREDENTIAL_CHANGE_REFUSED');
    expect(endpoint.received).toEqual([]);
  });
});
