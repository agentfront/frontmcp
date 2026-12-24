/**
 * The owner of an MCP 2026-07-28 task is the user the token names (`sub`), with its issuer and tenant: users signed in
 * through one OAuth client never share a task, only a client's own token (no `sub`) is owned by that client, and a
 * tenant's key is never the key of a caller without a tenant.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { issuerSubjectKey, issuerTenantSubjectKey } from '@frontmcp/auth';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { resolveTaskPrincipal } from '../dispatcher';

const ISSUER = 'https://idp.example.com';
const CLIENT = 'shared-desktop-client';
const TASKS_EXT = { extensions: { 'io.modelcontextprotocol/tasks': {} } };

@Tool({ name: 'ledger_report', inputSchema: {}, execution: { taskSupport: 'optional' } })
class LedgerReportTool extends ToolContext {
  async execute() {
    await new Promise((resolve) => setTimeout(resolve, 200));
    return { rows: ['ledger row'] };
  }
}

@App({ id: 'ledger', name: 'Ledger', tools: [LedgerReportTool] })
class LedgerApp {}

describe('MCP 2026-07-28 task owner', () => {
  const servers: TestFetchServer[] = [];
  let server: TestFetchServer;
  let sign: (claims: Record<string, unknown>, options?: { issuer?: string }) => Promise<string>;

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'owner-key', alg: 'RS256', use: 'sig' };
    sign = (claims, options = {}) => {
      const jwt = new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'owner-key' }).setIssuedAt();
      if (options.issuer !== '') jwt.setIssuer(options.issuer ?? ISSUER);
      return jwt.setExpirationTime('10m').sign(privateKey);
    };
    server = await createTestFetchServer({
      info: { name: 'task-owner', version: '1.0.0' },
      apps: [LedgerApp],
      tasks: { enabled: true },
      auth: {
        mode: 'transparent',
        provider: ISSUER,
        providerConfig: { jwks: { keys: [jwk] } },
        requireAudience: false,
        tenant: 'org_id',
      },
    } as FrontMcpConfigInput);
    servers.push(server);
  });

  afterAll(async () => {
    await disposeServers(servers);
  });

  async function call(token: string, method: string, params: Record<string, unknown>) {
    const response = await rpc20260728(server.handler, method, params, {
      headers: { authorization: `Bearer ${token}` },
      capabilities: TASKS_EXT,
    });
    return { message: response.message as Record<string, any> };
  }

  /** The HTTP status a tools/call with the token gets. */
  async function statusOf(token: string): Promise<number> {
    try {
      const response = await rpc20260728(
        server.handler,
        'tools/call',
        { name: 'ledger_report', arguments: {} },
        { headers: { authorization: `Bearer ${token}` }, capabilities: TASKS_EXT },
      );
      return response.status;
    } catch (error) {
      return Number(/HTTP (\d+)/.exec(String(error))?.[1]);
    }
  }

  async function startTask(token: string): Promise<string> {
    const { message } = await call(token, 'tools/call', { name: 'ledger_report', arguments: {} });
    const taskId = message['result']?.task?.taskId as string;
    expect(taskId).toEqual(expect.any(String));
    return taskId;
  }

  it('keeps a task to the user who started it, though another user signed in through the same client', async () => {
    const nour = await sign({ sub: 'nour', azp: CLIENT, client_id: CLIENT, org_id: 'acme', sid: 's-1' });
    const omar = await sign({ sub: 'omar', azp: CLIENT, client_id: CLIENT, org_id: 'acme', sid: 's-2' });
    const taskId = await startTask(nour);

    for (const method of ['tasks/get', 'tasks/cancel']) {
      const { message } = await call(omar, method, { taskId });
      expect(message['error']?.message).toBe('Task not found');
    }
    expect((await call(nour, 'tasks/get', { taskId })).message['result']?.taskId).toBe(taskId);
  });

  it('takes the client as the owner only for its own token, which names no user', async () => {
    const clientToken = await sign({ client_id: CLIENT, gty: 'client-credentials', org_id: 'acme' });
    const taskId = await startTask(clientToken);

    expect((await call(clientToken, 'tasks/get', { taskId })).message['result']?.taskId).toBe(taskId);
    const nour = await sign({ sub: 'nour', azp: CLIENT, client_id: CLIENT, org_id: 'acme', sid: 's-3' });
    expect((await call(nour, 'tasks/get', { taskId })).message['error']?.message).toBe('Task not found');
  });

  it("refuses a person's token without a subject instead of naming the client it came through", async () => {
    const subjectless = await sign({ azp: CLIENT, client_id: CLIENT, sid: 's-4', org_id: 'acme' });

    await expect(statusOf(subjectless)).resolves.toBe(401);
  });

  it('refuses a token without an issuer, so no caller is keyed by its subject alone', async () => {
    const issuerless = await sign({ sub: `${issuerTenantSubjectKey(ISSUER, 'acme', 'nour')}` }, { issuer: '' });

    await expect(statusOf(issuerless)).resolves.toBe(401);
  });

  it('answers a call with a `task` parameter at once when the client declares no tasks extension', async () => {
    const token = await sign({ sub: 'nour', org_id: 'acme' });

    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name: 'ledger_report', arguments: {}, task: {} },
      { headers: { authorization: `Bearer ${token}` } },
    );

    expect(message.result).toMatchObject({ resultType: 'complete', structuredContent: { rows: ['ledger row'] } });
  });

  it('gives a tenant a key no caller with an issuer and no tenant has', () => {
    const tenantKey = issuerTenantSubjectKey(ISSUER, 'acme', 'nour');
    const spelledLikeIt = tenantKey.slice(tenantKey.indexOf('.') + 1);

    expect(tenantKey).not.toBe(issuerSubjectKey(ISSUER, 'nour'));
    expect(tenantKey).not.toBe(issuerSubjectKey(ISSUER, spelledLikeIt));
    expect(resolveTaskPrincipal({ clientId: 'nour', user: { iss: ISSUER }, extra: { tenant: 'acme' } })).toBe(
      tenantKey,
    );
    expect(resolveTaskPrincipal({ clientId: 'nour', user: { iss: ISSUER } })).toBe(issuerSubjectKey(ISSUER, 'nour'));
  });
});
