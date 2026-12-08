/**
 * `authProvidersVault.audit` on a real local-mode server (#1672): one `credential.audit` log line per change and use of
 * a credential, connect pages included, with the documented fields, and no credential value anywhere in the logs.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { newBrowser, type BrowserFetch } from './browser-fetch';
import { signInWithApiKey } from './sign-in';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-local-auth/src/main.credential-audit.ts';
const CLIENT_ID = 'local-credential-audit-client';
const REDIRECT_URI = 'http://127.0.0.1:9883/callback';
const SECRETS = [
  'crm-e2e-factory-placeholder',
  'crm-e2e-refreshed-placeholder',
  'ledger-e2e-source-placeholder',
  'broken-e2e-factory-placeholder',
  'notes-e2e-set-placeholder',
  'notes-e2e-rotated-placeholder',
  'tk_alice_audit',
  'sk-test-alice',
];

interface AuditLine {
  type: string;
  providers: string[];
  outcome: string;
  reason?: string;
  errorId?: string;
  issuer?: string;
  subject?: string;
  sessionId?: string;
  tenant?: string;
  at: string;
}

function auditLinesOf(server: TestServer): AuditLine[] {
  return server
    .getLogs()
    .flatMap((line) => line.split('\n'))
    .filter((line) => line.includes('credential.audit {'))
    .map(
      (line) => JSON.parse(line.slice(line.indexOf('credential.audit {') + 'credential.audit '.length)) as AuditLine,
    );
}

async function signedInClient(baseUrl: string, browser: BrowserFetch): Promise<McpTestClient> {
  const token = await signInWithApiKey(baseUrl, {
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    apiKey: 'sk-test-alice',
    browser,
  });
  return McpTestClient.create({ baseUrl, transport: 'streamable-http', auth: { token } }).buildAndConnect();
}

function submit(browser: BrowserFetch, baseUrl: string, connectUrl: string, value: string): Promise<Response> {
  const token = new URL(connectUrl).searchParams.get('token') ?? '';
  return browser(`${baseUrl}/oauth/connect`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, value }).toString(),
    redirect: 'manual',
  });
}

/** Every use and change the spec makes, as alice: tools, then her connect page refused, rejected and used. */
async function useAndChangeCredentials(server: TestServer): Promise<void> {
  const baseUrl = server.info.baseUrl;
  const aliceBrowser = newBrowser();
  const alice = await signedInClient(baseUrl, aliceBrowser);
  try {
    expect(await alice.tools.call('use-credentials', {})).toBeSuccessful();
    expect(await alice.tools.call('change-notes-credential', {})).toBeSuccessful();
    const refused = await alice.tools.call('ticketing-status', {});
    const connectUrl = (refused.raw._meta as { authUrl?: string } | undefined)?.authUrl ?? '';
    expect(connectUrl).toContain('/oauth/connect?token=');

    expect((await newBrowser()(connectUrl, { redirect: 'manual' })).status).toBe(403);
    expect((await submit(aliceBrowser, baseUrl, connectUrl, 'not-a-key')).status).toBe(200);
    expect(await (await submit(aliceBrowser, baseUrl, connectUrl, 'tk_alice_audit')).text()).toContain(
      'is now connected',
    );
  } finally {
    await alice.disconnect();
  }
}

function startServer(env: Record<string, string> = {}): Promise<TestServer> {
  return TestServer.start({
    command: `npx tsx ${SERVER_ENTRY}`,
    project: 'demo-e2e-local-auth',
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
    env,
  });
}

describe('authProvidersVault.audit: true', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer();
    await useAndChangeCredentials(server);
  }, 120000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('logs one line per change and use, in order', () => {
    const lines = auditLinesOf(server).map(({ type, providers, outcome, reason }) => ({
      type,
      providers,
      outcome,
      ...(reason !== undefined && { reason }),
    }));

    expect(lines).toEqual([
      { type: 'acquired', providers: ['crm'], outcome: 'success' },
      { type: 'refreshed', providers: ['crm'], outcome: 'success' },
      { type: 'source-hit', providers: ['ledger'], outcome: 'success' },
      { type: 'factory-error', providers: ['broken'], outcome: 'failure', reason: 'factory' },
      { type: 'set', providers: ['notes'], outcome: 'success' },
      { type: 'rotated', providers: ['notes'], outcome: 'success' },
      { type: 'revoked', providers: ['notes'], outcome: 'success' },
      { type: 'connect-refused', providers: ['ticketing'], outcome: 'refused', reason: 'signed_in_browser_required' },
      { type: 'connect-refused', providers: ['ticketing'], outcome: 'refused', reason: 'value_rejected' },
      { type: 'set', providers: ['ticketing'], outcome: 'success' },
      { type: 'connect-used', providers: ['ticketing'], outcome: 'success' },
    ]);
  });

  it('logs the caller hashed: the same subject on every line, never the clear one', () => {
    const lines = auditLinesOf(server);
    const subjects = new Set(lines.map(({ subject }) => subject));

    expect(subjects.size).toBe(1);
    expect([...subjects][0]).toMatch(/^[0-9a-f]{32}$/);
    for (const line of lines) {
      expect(line.issuer).toMatch(/^[0-9a-f]{32}$/);
      expect(Number.isNaN(Date.parse(line.at))).toBe(false);
    }
    const toolLine = lines.find(({ type }) => type === 'acquired');
    expect(toolLine?.sessionId).toMatch(/^[0-9a-f]{32}$/);
    expect(lines.find(({ type }) => type === 'factory-error')?.errorId).toMatch(/^err_/);
  });

  it('logs no credential value, sign-in key or entered value, on any line', () => {
    const logs = server.getLogs().join('\n');

    for (const secret of SECRETS) expect(logs).not.toContain(secret);
  });
});

describe("authProvidersVault.audit: { identifiers: 'clear' }", () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await startServer({ AUDIT_IDENTIFIERS: 'clear' });
    await useAndChangeCredentials(server);
  }, 120000);

  afterAll(async () => {
    if (server) await server.stop();
  });

  it('logs the issuer and subject as they are, and still no credential value', () => {
    const [first] = auditLinesOf(server);

    expect(first.issuer).toMatch(/^https?:\/\//);
    expect(first.subject).not.toMatch(/^[0-9a-f]{32}$/);
    const logs = server.getLogs().join('\n');
    for (const secret of SECRETS) expect(logs).not.toContain(secret);
  });
});
