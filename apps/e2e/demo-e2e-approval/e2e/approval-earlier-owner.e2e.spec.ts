/** Approvals kept in SQLite before users were named with their issuer go to no partner user whose id spells them. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { expect, TestServer } from '@frontmcp/testing';
import { createStorage } from '@frontmcp/utils';

const ISSUER = 'https://auth.approval-e2e.test';
const PARTNER_ISSUER = 'https://partner.approval-e2e.test';
const SUBJECT = '1001';
const DEPLOY_SERVICE_TOOL_ID = 'ops:deploy-service';
/** The partner issuer's user 1001 as approvals name it now, and the subject of an own-issuer user before the upgrade. */
const PARTNER_USER_ID = `issuer-principal:${encodeURIComponent(PARTNER_ISSUER)}:${SUBJECT}`;

interface CallAnswer {
  result?: { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  error?: { message: string };
}

/** One MCP 2026-07-28 `tools/call`, without a session, signed in with `token`. */
async function callTool(server: TestServer, token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await fetch(server.info.baseUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'approval-earlier-owner-e2e', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  const text = (await response.text()).trim();
  const frames = text.startsWith('event:') || text.startsWith('data:') ? text.split(/\r?\n/) : [];
  const last = frames.filter((line) => line.startsWith('data:')).pop();
  return JSON.parse(last ? last.slice('data:'.length) : text) as CallAnswer;
}

function textOf(answer: CallAnswer): string {
  return (answer.result?.content ?? []).map((part) => part.text ?? '').join('\n') + (answer.error?.message ?? '');
}

/** A call that ran: a result, no JSON-RPC error, and no tool error. */
function expectRan(answer: CallAnswer): void {
  expect(answer.error).toBeUndefined();
  expect(answer.result).toBeDefined();
  expect(answer.result?.isError).toBeFalsy();
}

/** An id as the approval store encodes it in a key. */
function encoded(id: string): string {
  return id.replace(/%/g, '%25').replace(/:/g, '%3A');
}

/** An approval of deploy-service as the store kept it before the upgrade. */
function earlierApproval(scope: 'user' | 'session', owner: { userId?: string; sessionId?: string }): string {
  return JSON.stringify({
    toolId: DEPLOY_SERVICE_TOOL_ID,
    state: 'approved',
    scope,
    grantedAt: Date.now(),
    grantedBy: { source: 'user' },
    ...owner,
  });
}

/** Writes the "always allow" and the session grant without a session of `PARTNER_USER_ID` and of `SUBJECT`. */
async function seedEarlierApprovals(path: string): Promise<void> {
  const root = await createStorage({ type: 'sqlite', sqlite: { path } });
  const approvals = root.namespace('approval');
  const earlierStatelessSession = `stateless-user:${PARTNER_USER_ID}`;
  await approvals.set(
    `${DEPLOY_SERVICE_TOOL_ID}:user:${encoded(PARTNER_USER_ID)}`,
    earlierApproval('user', { userId: PARTNER_USER_ID }),
  );
  await approvals.set(
    `${DEPLOY_SERVICE_TOOL_ID}:session:${encoded(earlierStatelessSession)}`,
    earlierApproval('session', { sessionId: earlierStatelessSession }),
  );
  await approvals.set(`${DEPLOY_SERVICE_TOOL_ID}:user:${SUBJECT}`, earlierApproval('user', { userId: SUBJECT }));
  await root.disconnect();
}

describe('Approvals kept before users were named with their issuer E2E', () => {
  let server: TestServer;
  let dir: string;
  let signIn: (issuer: string) => Promise<string>;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'approval-earlier-owner-'));
    const sqlitePath = join(dir, 'approval.sqlite');
    await seedEarlierApprovals(sqlitePath);
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'e2e-key', alg: 'RS256', use: 'sig' };
    signIn = (issuer) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'e2e-key' })
        .setIssuer(issuer)
        .setSubject(SUBJECT)
        .setIssuedAt()
        .setExpirationTime('30m')
        .sign(privateKey);
    server = await TestServer.start({
      command: 'npx tsx apps/e2e/demo-e2e-approval/src/main-issuers.ts',
      project: 'demo-e2e-approval',
      env: {
        APPROVAL_E2E_ISSUER: ISSUER,
        APPROVAL_E2E_PARTNER_ISSUER: PARTNER_ISSUER,
        APPROVAL_E2E_JWKS: JSON.stringify({ keys: [jwk] }),
        APPROVAL_E2E_SQLITE: sqlitePath,
      },
      startupTimeout: 60000,
    });
  }, 90000);

  afterAll(async () => {
    await server?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('the partner user does not get the approvals of the subject its id now spells', async () => {
    const partnerDeploy = await callTool(server, await signIn(PARTNER_ISSUER), 'deploy-service', { service: 'search' });

    expect(partnerDeploy.result?.isError).toBe(true);
    expect(textOf(partnerDeploy)).toContain('requires approval to execute');
  });

  it('an own-issuer user keeps the "always allow" it gave before', async () => {
    const ownDeploy = await callTool(server, await signIn(ISSUER), 'deploy-service', { service: 'billing' });

    expectRan(ownDeploy);
    expect(textOf(ownDeploy)).toContain('billing');
  });

  it('the partner user runs the tool once it allows it itself', async () => {
    const partner = await signIn(PARTNER_ISSUER);

    expectRan(await callTool(server, partner, 'always-allow-deploy'));
    const partnerDeploy = await callTool(server, partner, 'deploy-service', { service: 'search' });
    expectRan(partnerDeploy);
    expect(textOf(partnerDeploy)).toContain('search');
  });
});
