/**
 * Persistent questions with `auth.tenant`: a question belongs to the tenant of the caller that asked it. The same
 * user (same issuer and `sub`) signed in under another tenant neither sees it in the inbox, answers it, nor gets its
 * answer.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, McpTestClient, MockOAuthServer, TestServer, TestTokenFactory } from '@frontmcp/testing';
import { mkdtemp, rm } from '@frontmcp/utils';

const SERVER_ENTRY = 'apps/e2e/demo-e2e-elicitation/src/main.questions.ts';
const INBOX_LINK = /question inbox sign-in link: (\S+)/;

interface InboxQuestion {
  id: string;
  key: string;
  message: string;
  answered: boolean;
}

describe('Persistent questions with auth.tenant E2E', () => {
  let home: string;
  let mockOAuth: MockOAuthServer;
  let tokenFactory: TestTokenFactory;
  let server: TestServer;
  const clients: McpTestClient[] = [];

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'frontmcp-questions-tenants-'));
    tokenFactory = new TestTokenFactory({ issuer: 'http://localhost', audience: 'frontmcp-test' });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false });
    const probe = await mockOAuth.start();
    await mockOAuth.stop();
    tokenFactory = new TestTokenFactory({ issuer: probe.issuer, audience: probe.issuer });
    mockOAuth = new MockOAuthServer(tokenFactory, { debug: false, port: probe.port });
    const idp = await mockOAuth.start();

    server = await TestServer.start({
      command: `npx tsx ${SERVER_ENTRY}`,
      project: 'demo-e2e-elicitation',
      env: {
        IDP_PROVIDER_URL: idp.baseUrl,
        IDP_EXPECTED_AUDIENCE: idp.issuer,
        FRONTMCP_HOME: home,
        QUESTIONS_E2E_TENANT_CLAIM: 'org_id',
      },
      startupTimeout: 90_000,
      debug: process.env['DEBUG'] === '1',
    });
  }, 120_000);

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.disconnect().catch(() => undefined)));
    if (server) await server.stop();
    if (mockOAuth) await mockOAuth.stop();
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function connect(tenant: string): Promise<McpTestClient> {
    return connectWithToken(await tokenFactory.createTestToken({ sub: 'nour', claims: { org_id: tenant } }));
  }

  async function connectWithToken(token: string): Promise<McpTestClient> {
    const client = await McpTestClient.create({
      baseUrl: server.info.baseUrl,
      transport: 'streamable-http',
      auth: { token },
    }).buildAndConnect();
    clients.push(client);
    return client;
  }

  /** Have the caller print an inbox link on the server console, and read it there as the person at the machine does. */
  async function inboxLink(mcp: McpTestClient): Promise<string> {
    const printedBefore = server.getLogs().length;
    const result = await mcp.tools.call('inbox-link', {});
    expect(result).toBeSuccessful();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const line = server
        .getLogs()
        .slice(printedBefore)
        .find((entry) => INBOX_LINK.test(entry));
      if (line) {
        const link = (INBOX_LINK.exec(line) as RegExpExecArray)[1];
        expect(JSON.stringify(result)).not.toContain(new URL(link, server.info.baseUrl).searchParams.get('code'));
        return new URL(link, server.info.baseUrl).toString();
      }
      await new Promise((settle) => setTimeout(settle, 50));
    }
    throw new Error('the server printed no inbox link');
  }

  /** Sign a person in with the caller's inbox link, as the inbox page does, and return their session cookie. */
  async function signIn(mcp: McpTestClient): Promise<string> {
    const code = new URL(await inboxLink(mcp)).searchParams.get('code') ?? '';
    const response = await fetch(`${server.info.baseUrl}/_frontmcp/people/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: server.info.baseUrl },
      body: new URLSearchParams({ code }).toString(),
      redirect: 'manual',
    });
    expect(response.status).toBe(200);
    return (response.headers.get('set-cookie') ?? '').split(';')[0];
  }

  async function inbox(cookie: string): Promise<InboxQuestion[]> {
    const response = await fetch(`${server.info.baseUrl}/_frontmcp/questions`, { headers: { Cookie: cookie } });
    expect(response.status).toBe(200);
    return ((await response.json()) as { questions: InboxQuestion[] }).questions;
  }

  /** The question once the inbox shows it, waiting generously for a loaded machine. */
  async function waitForQuestion(cookie: string, key: string, timeoutMs = 30_000): Promise<InboxQuestion> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const question = (await inbox(cookie)).find((candidate) => candidate.key === key && !candidate.answered);
      if (question) return question;
      await new Promise((settle) => setTimeout(settle, 100));
    }
    throw new Error(`the question "${key}" never reached the inbox`);
  }

  function answer(cookie: string, id: string, body: unknown, origin = server.info.baseUrl): Promise<Response> {
    return fetch(`${server.info.baseUrl}/_frontmcp/questions/${id}/answer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin },
      body: JSON.stringify(body),
    });
  }

  it('shows the question to the same user in no other tenant, and lets no other tenant answer it', async () => {
    const acme = await connect('acme');
    const acmeCookie = await signIn(acme);
    const asked = await acme.tools.call('approve-deploy', { version: '7.0.0', waitMs: 1_500 });
    expect(asked.isError).toBe(true);
    const question = await waitForQuestion(acmeCookie, 'deploy-7.0.0');

    const globex = await connect('globex');
    const globexCookie = await signIn(globex);
    expect((await inbox(globexCookie)).map((candidate) => candidate.id)).not.toContain(question.id);
    expect((await answer(globexCookie, question.id, { action: 'accept', content: { approve: true } })).status).toBe(
      404,
    );

    expect((await answer(acmeCookie, question.id, { action: 'accept', content: { approve: true } })).status).toBe(200);
    const globexCall = await globex.tools.call('approve-deploy', { version: '7.0.0', waitMs: 1_500 });
    expect(globexCall.isError).toBe(true);

    const delivered = await acme.tools.call('approve-deploy', { version: '7.0.0', waitMs: 1_500 });
    expect(delivered).toBeSuccessful();
  });
});
