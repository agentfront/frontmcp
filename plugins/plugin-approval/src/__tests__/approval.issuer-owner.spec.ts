/** Tool approvals belong to the user's issuer and subject: the same `sub` at two trusted issuers is two users. */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { z } from '@frontmcp/lazy-zod';
import { App, FrontMcpInstance, LogLevel, Tool, ToolContext, type FrontMcpLogger } from '@frontmcp/sdk';
import { createMemoryStorage, type RootStorage } from '@frontmcp/utils';

import { approvalUserId, resolveApprovalIdentity, type ApprovalIdentity } from '../approval.identity';
import { ApprovalDecisionRecorder, pendingRequestKey } from '../external/approval-decisions';
import { ApprovalPlugin } from '../index';
import { createApprovalService } from '../services/approval.service';
import { ChallengeService } from '../services/challenge.service';
import { ApprovalStorageStore } from '../stores/approval-storage.store';
import { ApprovalScope, ApprovalState } from '../types';

const OWN_ISSUER = 'https://auth.example.com';
const PARTNER_ISSUER = 'https://partner.example.com';
const SUBJECT = '1001';
const TOOL_ID = 'ops:deploy_service';

/** The caller of a verified token: `principalIssuer` is set only for a token of another issuer than the server's own. */
function callerOf(issuer: string, sessionId?: string, tenant?: string): ApprovalIdentity {
  const principalIssuer = issuer === OWN_ISSUER ? undefined : issuer;
  return resolveApprovalIdentity({
    verifiedSessionId: sessionId,
    authInfo: { clientId: SUBJECT, extra: { principalIssuer, ...(tenant !== undefined && { tenant }) } },
  });
}

const silentLogger = { warn: jest.fn() } as unknown as FrontMcpLogger;

describe('approval user id', () => {
  it('keeps the subject of a user of the server’s own issuer', () => {
    expect(callerOf(OWN_ISSUER)).toEqual({ sessionId: `stateless-user:${SUBJECT}`, userId: SUBJECT });
    expect(callerOf(OWN_ISSUER, 'session-1')).toEqual({ sessionId: 'session-1', userId: SUBJECT });
  });

  it('names a user of another issuer by issuer and subject', () => {
    const partner = callerOf(PARTNER_ISSUER);

    expect(partner.userId).toBe(`issuer-principal:${encodeURIComponent(PARTNER_ISSUER)}:${SUBJECT}`);
    expect(partner.sessionId).toBe(`stateless-caller:${partner.userId}`);
  });

  it("names a user with the issuer of the app's sign-in, where the apps of a server have several", () => {
    const extra = { signInIssuer: OWN_ISSUER };
    const { userId } = resolveApprovalIdentity({
      verifiedSessionId: undefined,
      authInfo: { clientId: SUBJECT, extra },
    });

    expect(userId).toBe(approvalUserId(SUBJECT, { principalIssuer: OWN_ISSUER }));
  });

  it('adds the tenant of a user of any issuer', () => {
    expect(callerOf(PARTNER_ISSUER, undefined, 'acme').userId).toBe(
      `tenant-principal:acme:issuer-principal:${encodeURIComponent(PARTNER_ISSUER)}:${SUBJECT}`,
    );
    expect(callerOf(OWN_ISSUER, undefined, 'acme').userId).toBe(`tenant-principal:acme:principal:${SUBJECT}`);
  });

  it('names an own-issuer subject that starts like a qualified id by its principal form', () => {
    const qualified = approvalUserId(SUBJECT, { principalIssuer: PARTNER_ISSUER });

    expect(approvalUserId(qualified)).toBe(`principal:${qualified}`);
    expect(approvalUserId('principal:x')).toBe('principal:principal:x');
    expect(approvalUserId('tenant-principal:x')).toBe('principal:tenant-principal:x');
  });

  it('gives every (issuer, tenant, subject) its own user id, whatever the subject spells', () => {
    const subjects = [
      SUBJECT,
      `issuer-principal:${encodeURIComponent(PARTNER_ISSUER)}:${SUBJECT}`,
      `principal:issuer-principal:${encodeURIComponent(PARTNER_ISSUER)}:${SUBJECT}`,
      `principal:${SUBJECT}`,
      `tenant-principal:acme:principal:${SUBJECT}`,
    ];
    const issuers = [undefined, PARTNER_ISSUER, 'https://other.example.com'];
    const ids = new Map<string, string>();
    for (const subject of subjects) {
      for (const principalIssuer of issuers) {
        for (const tenant of [undefined, 'acme']) {
          const pair = JSON.stringify([principalIssuer ?? null, tenant ?? null, subject]);
          ids.set(approvalUserId(subject, { principalIssuer, tenant }), pair);
        }
      }
    }

    expect(ids.size).toBe(subjects.length * issuers.length * 2);
  });
});

describe('approvals of the same subject at two issuers', () => {
  let storage: RootStorage;
  let store: ApprovalStorageStore;
  const own = () => callerOf(OWN_ISSUER);
  const partner = () => callerOf(PARTNER_ISSUER);

  beforeEach(async () => {
    storage = createMemoryStorage();
    await storage.connect();
    store = new ApprovalStorageStore({ storageInstance: storage, cleanupIntervalSeconds: 0 });
    await store.initialize();
  });

  afterEach(async () => {
    await store.close();
  });

  const serviceOf = ({ sessionId, userId }: ApprovalIdentity) => createApprovalService(store, sessionId, userId);

  it('does not share an "always allow" grant', async () => {
    await serviceOf(own()).grantUserApproval(TOOL_ID);

    await expect(serviceOf(own()).isApproved(TOOL_ID)).resolves.toBe(true);
    await expect(serviceOf(partner()).isApproved(TOOL_ID)).resolves.toBe(false);
    await expect(serviceOf(partner()).getUserApprovals()).resolves.toEqual([]);
  });

  it('keeps the own issuer’s grant under the key it always had', async () => {
    await serviceOf(own()).grantUserApproval(TOOL_ID);
    await serviceOf(partner()).grantUserApproval(TOOL_ID);

    const keys = await storage.namespace('approval').keys('*');
    expect(keys).toContain(`${TOOL_ID}:user:${SUBJECT}`);
    expect(keys).toHaveLength(2);
  });

  it('does not share a session grant made without a session', async () => {
    await serviceOf(own()).grantSessionApproval(TOOL_ID);

    await expect(serviceOf(partner()).isApproved(TOOL_ID)).resolves.toBe(false);
  });

  it('does not let one user add to the other’s grants', async () => {
    await serviceOf(partner()).grantUserApproval(TOOL_ID);

    await expect(serviceOf(own()).isApproved(TOOL_ID)).resolves.toBe(false);
  });

  it('records an external decision for the user it was asked for only', async () => {
    const decisions = new ApprovalDecisionRecorder(store, () => undefined, silentLogger);
    await decisions.approve({ toolId: TOOL_ID, ...own() }, { scope: ApprovalScope.USER }, 'webhook');
    await decisions.deny({ toolId: TOOL_ID, ...partner() }, {}, 60_000, 'webhook');

    await expect(store.getApproval(TOOL_ID, own().sessionId, own().userId)).resolves.toMatchObject({
      state: ApprovalState.APPROVED,
    });
    await expect(store.getApproval(TOOL_ID, partner().sessionId, partner().userId)).resolves.toMatchObject({
      state: ApprovalState.DENIED,
    });
  });

  it('keeps a pending review of one user apart from the other’s', async () => {
    const challenges = new ChallengeService({ storageInstance: storage });
    await challenges.initialize();
    const ownKey = pendingRequestKey({ toolId: TOOL_ID, ...own() });
    const partnerKey = pendingRequestKey({ toolId: TOOL_ID, ...partner() });

    expect(ownKey).not.toBe(partnerKey);
    await expect(challenges.claimPendingRequest(ownKey)).resolves.toBe(true);
    await expect(challenges.claimPendingRequest(partnerKey)).resolves.toBe(true);
    await challenges.close();
  });

  it('gives CodeCall’s ledger no grant of the other user to count', async () => {
    await serviceOf(own()).grantUserApproval('codecall:approval:abc', { metadata: { maxCalls: 1 } });

    const seenByPartner = await serviceOf(partner()).queryApprovals({
      toolId: 'codecall:approval:abc',
      states: [ApprovalState.APPROVED, ApprovalState.DENIED],
      includeExpired: false,
    });
    expect(seenByPartner).toEqual([]);
  });

  it('refuses a record copied under the other user’s key', async () => {
    await serviceOf(own()).grantUserApproval(TOOL_ID);
    const approvals = storage.namespace('approval');
    const ownRecord = await approvals.get(`${TOOL_ID}:user:${SUBJECT}`);
    const partnerUserPart = (partner().userId ?? '').replace(/%/g, '%25').replace(/:/g, '%3A');
    await approvals.set(`${TOOL_ID}:user:${partnerUserPart}`, ownRecord ?? '');

    await expect(store.getApprovals(TOOL_ID, partner().sessionId, partner().userId)).resolves.toEqual([]);
  });
});

describe('approval gate with two trusted issuers', () => {
  const executed: string[] = [];

  @Tool({
    name: 'deploy_service',
    description: 'Deploys a service',
    inputSchema: { service: z.string() },
    approval: { required: true, defaultScope: ApprovalScope.USER },
  })
  class DeployServiceTool extends ToolContext {
    async execute(input: { service: string }) {
      executed.push(input.service);
      return { deployed: input.service };
    }
  }

  @Tool({ name: 'always_allow_deploy', description: 'Grants the caller user approval to deploy', inputSchema: {} })
  class AlwaysAllowDeployTool extends ToolContext {
    async execute() {
      await this.approval.grantUserApproval(TOOL_ID);
      return { approved: true };
    }
  }

  @App({
    id: 'ops',
    name: 'Ops',
    plugins: [ApprovalPlugin.init({ storage: { type: 'memory' } })],
    tools: [DeployServiceTool, AlwaysAllowDeployTool],
  })
  class OpsApp {}

  let handler: (request: Request) => Promise<Response>;
  let tokenOf: (issuer: string) => Promise<string>;
  let requestId = 1;

  async function callTool(issuer: string, name: string, args: Record<string, unknown> = {}): Promise<string> {
    const response = await handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${await tokenOf(issuer)}`,
          'mcp-protocol-version': '2026-07-28',
          'mcp-method': 'tools/call',
          'mcp-name': name,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: requestId++,
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              'io.modelcontextprotocol/clientInfo': { name: 'approval-issuers-spec', version: '1.0.0' },
              'io.modelcontextprotocol/clientCapabilities': {},
            },
          },
        }),
      }),
    );
    return response.text();
  }

  beforeAll(async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'issuers-spec', alg: 'RS256', use: 'sig' };
    tokenOf = (issuer) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'issuers-spec' })
        .setIssuer(issuer)
        .setSubject(SUBJECT)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey);
    handler = await FrontMcpInstance.createFetchHandler({
      info: { name: 'approval-issuers', version: '1.0.0' },
      apps: [OpsApp],
      auth: {
        mode: 'transparent',
        provider: OWN_ISSUER,
        providerConfig: { jwks: { keys: [jwk] }, additionalIssuers: [PARTNER_ISSUER] },
        requireAudience: false,
      },
      logging: { level: LogLevel.Off },
    });
  });

  it('runs the tool for the user who allowed it, and asks the same subject at the other issuer', async () => {
    expect(await callTool(OWN_ISSUER, 'always_allow_deploy')).toContain('approved');

    await callTool(OWN_ISSUER, 'deploy_service', { service: 'own' });
    const partnerAnswer = await callTool(PARTNER_ISSUER, 'deploy_service', { service: 'partner' });

    expect(partnerAnswer).toContain('requires approval');
    expect(executed).toEqual(['own']);
  });
});
