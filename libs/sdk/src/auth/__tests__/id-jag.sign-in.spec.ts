/**
 * What an identity provider says of a sign-in in an ID-JAG (`acr`, `amr`, `auth_time`) and of who acts for the person
 * (`act`): rules ask for it, and it stays with the caller in a session, a stored subscription and a background run.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK } from 'jose';

import { JWT_BEARER_GRANT_TYPE } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { decodeJwtPayload, disposeServers, postForm } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, event, Job, JobContext, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type EventSubscriptions } from '../../event/subscription/event-subscriptions';
import { type Scope } from '../../scope/scope.instance';
import { runHttpRequestFlowWeb } from '../../transport/web-fetch-handler';
import { buildPersistentWebStandardMcp } from '../../transport/web-standard-mcp';

jest.setTimeout(30_000);

const HOST = 'desk.example.com';
const ISSUER = `http://${HOST}`;
const IDP = 'https://acme.idp.example';
const AGENTS = 'https://agents.example';
const SECRET = 'assistant-test-value';

/** The word of one provider: what `amr` and `act` mean is for the provider to say, so a rule names it too. */
const saidByAcme = { path: 'claims.id_jag.iss', op: 'eq' as const, value: IDP };
const mfaOnly = {
  attributes: { conditions: [saidByAcme, { path: 'claims.amr', op: 'contains' as const, value: 'mfa' }] },
};

@Tool({ name: 'approve', inputSchema: {}, authorities: mfaOnly })
class ApproveTool extends ToolContext {
  async execute() {
    return { approved: true };
  }
}

const servedActor = { path: 'claims.act.sub', op: 'eq' as const, value: 'agent-1' };

@Tool({
  name: 'for_agent',
  inputSchema: {},
  authorities: { attributes: { conditions: [saidByAcme, servedActor] } },
})
class ForAgentTool extends ToolContext {
  async execute() {
    return { act: this.auth.claims['act'] };
  }
}

@Tool({
  name: 'for_earlier_agent',
  inputSchema: {},
  authorities: { attributes: { conditions: [{ path: 'claims.act.act', op: 'exists', value: true }] } },
})
class ForEarlierAgentTool extends ToolContext {
  async execute() {
    return {};
  }
}

const signInOf = ({ acr, amr, auth_time, act }: Readonly<Record<string, unknown>>) => ({ acr, amr, auth_time, act });

@Job({ name: 'report', inputSchema: {}, outputSchema: { claims: z.unknown() } })
class ReportJob extends JobContext {
  async execute() {
    return { claims: signInOf(this.auth.claims) };
  }
}

const dealWon = event({
  name: 'deal.won',
  payloadSchema: { dealId: z.string() },
  authorities: mfaOnly,
} as never);

@App({
  id: 'desk',
  name: 'Desk',
  tools: [ApproveTool, ForAgentTool, ForEarlierAgentTool],
  jobs: [ReportJob],
  events: [dealWon],
})
class DeskApp {}

const servers: TestFetchServer[] = [];
let idpKey: CryptoKey;
let idpJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  idpKey = pair.privateKey;
  idpJwk = { ...(await exportJWK(pair.publicKey)), kid: 'idp-1', alg: 'ES256', use: 'sig' };
});

afterAll(() => disposeServers(servers));

async function serverWith(grants: Record<string, unknown> = {}): Promise<TestFetchServer> {
  const agent = {
    clientId: 'assistant',
    clientSecret: SECRET,
    tokenEndpointAuthMethod: 'client_secret_post',
    grantTypes: [JWT_BEARER_GRANT_TYPE],
  };
  const issuers = [{ profile: 'id-jag', issuer: IDP, jwks: { keys: [idpJwk] }, subjectPrefix: 'acme:' }];
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'local',
      local: { issuer: ISSUER },
      dcr: { clients: [agent] },
      assertionGrants: { issuers, ...grants },
    },
    authorities: {},
    jobs: { enabled: true },
    events: { webhook: { unsafeAllowLocalCallbacks: true } },
  } as unknown as FrontMcpConfigInput);
  servers.push(server);
  return server;
}

const now = Math.floor(Date.now() / 1000);
const SIGN_IN = { acr: 'urn:acme:gold', amr: ['pwd', 'mfa'], auth_time: now - 60 };
const ACTOR = { sub: 'agent-1', iss: AGENTS, act: { sub: 'agent-0', iss: AGENTS } };

async function answerFor(server: TestFetchServer, claims: Record<string, unknown>): Promise<Record<string, string>> {
  const assertion = await new SignJWT({
    iss: IDP,
    sub: 'U1',
    aud: ISSUER,
    jti: `jti-${Math.random()}`,
    client_id: 'assistant',
    ...claims,
  })
    .setProtectedHeader({ alg: 'ES256', kid: 'idp-1', typ: 'oauth-id-jag+jwt' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(idpKey);
  const form = { grant_type: JWT_BEARER_GRANT_TYPE, assertion, client_id: 'assistant', client_secret: SECRET };
  const response = await postForm(server.handler, '/oauth/token', form, HOST);
  return (await response.json()) as Record<string, string>;
}

const tokenFor = async (server: TestFetchServer, claims: Record<string, unknown>) =>
  (await answerFor(server, claims))['access_token'];

async function request(server: TestFetchServer, token: string, method: string, params: Record<string, unknown>) {
  const headers = { host: HOST, authorization: `Bearer ${token}` };
  return (await rpc20260728(server.handler, method, params, { headers })).message;
}

const call = async (server: TestFetchServer, token: string, name: string, args: Record<string, unknown> = {}) =>
  (await request(server, token, 'tools/call', { name, arguments: args })).result as
    { isError?: boolean; structuredContent?: Record<string, unknown> } | undefined;

describe('the answer to an ID-JAG', () => {
  it('names the resource its token is for', async () => {
    const answer = await answerFor(await serverWith(), {});

    expect(answer['resource']).toBe(ISSUER);
    expect(decodeJwtPayload(answer['access_token'])['aud']).toBe(answer['resource']);
  });
});

describe('how an identity provider signed a person in', () => {
  it('is what a rule asks for, together with the provider that says it', async () => {
    const server = await serverWith();

    const strong = await call(server, await tokenFor(server, SIGN_IN), 'approve');
    expect(strong?.structuredContent).toEqual({ approved: true });

    for (const claims of [{}, { amr: ['pwd'] }, { acr: 'mfa' }]) {
      const weak = await call(server, await tokenFor(server, claims), 'approve');
      expect(weak?.structuredContent).toBeUndefined();
    }
  });

  it('counts for a user of the host only when the host keeps it', async () => {
    for (const [answer, isServed] of [
      [{ sub: 'user-7' }, false],
      [{ sub: 'user-7', keepSignIn: true }, true],
    ] as const) {
      const server = await serverWith({ resolvePerson: () => answer });
      const result = await call(server, await tokenFor(server, SIGN_IN), 'approve');
      expect(result?.structuredContent).toEqual(isServed ? { approved: true } : undefined);
    }
  });

  it('stays with the person in a session, and in a run in the background', async () => {
    const server = await serverWith();
    const token = await tokenFor(server, { ...SIGN_IN, act: ACTOR });
    const scope = server.instance.getScopes()[0] as Scope;

    const sessionId = 'desk-session';
    const pair = await buildPersistentWebStandardMcp(scope, { sessionId });
    const send = async (body: Record<string, unknown>) => {
      const headers = {
        host: HOST,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        authorization: `Bearer ${token}`,
        ...(body['method'] !== 'initialize' && { 'mcp-session-id': sessionId }),
      };
      const init = { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...body }) };
      const response = await runHttpRequestFlowWeb(scope, new Request(`${ISSUER}/`, init), { persistent: pair });
      return response?.text();
    };
    const clientInfo = { name: 'desk', version: '1.0.0' };
    await send({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo },
    });
    await send({ method: 'notifications/initialized' });
    expect(await send({ id: 2, method: 'tools/call', params: { name: 'approve', arguments: {} } })).toContain(
      'approved',
    );

    const args = { name: 'report', input: {}, background: true };
    const runId = (await call(server, token, 'execute_job', args))?.structuredContent?.['runId'];
    let run: Record<string, unknown> | undefined;
    while (run?.['state'] !== 'completed') {
      run = (await call(server, token, 'get_job_status', { runId }))?.structuredContent;
      if (run?.['state'] === 'failed') throw new Error('the run failed');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(run['result']).toEqual({ claims: { ...SIGN_IN, act: ACTOR } });
  });

  it('stays with the owner of a stored subscription, whose access is checked again', async () => {
    const server = await serverWith();
    const scope = server.instance.getScopes()[0] as Scope;
    const { store, verifier } = scope.events?.subscriptions as EventSubscriptions;
    jest.spyOn(verifier, 'verify').mockResolvedValue({ outcome: 'verified', verifiedAt: Date.now() });
    const subscribe = async (claims: Record<string, unknown>) => {
      const delivery = { url: 'http://127.0.0.1:9/hooks', secret: generateStandardWebhookSecret() };
      const params = { name: 'deal.won', arguments: {}, delivery };
      return (await request(server, await tokenFor(server, claims), 'events/subscribe', params)) as {
        result?: { id: string };
        error?: unknown;
      };
    };

    const { result } = await subscribe({ ...SIGN_IN, act: ACTOR });
    expect((await subscribe({ sub: 'U2', amr: ['pwd'] })).error).toBeDefined();
    const id = result?.id ?? '';
    await store.update(id, { lastAuthorizedAt: 0 });

    expect((await scope.events?.publisher?.publish('deal.won', { dealId: 'd-1' }))?.matched).toBe(1);
    expect(signInOf((await store.get(id))?.subscriber.claims ?? {})).toEqual({
      ...SIGN_IN,
      act: { sub: 'agent-1', iss: AGENTS },
    });
  });
});

describe('who acts for a person', () => {
  it('is what a rule asks for: the current actor, never one before it', async () => {
    const server = await serverWith();
    const token = await tokenFor(server, { act: ACTOR });

    expect((await call(server, token, 'for_agent'))?.structuredContent).toEqual({ act: ACTOR });
    expect((await call(server, token, 'for_earlier_agent'))?.structuredContent).toBeUndefined();
    expect(decodeJwtPayload(token)).toMatchObject({ sub: 'acme:U1', act: ACTOR });

    const byEarlier = await tokenFor(server, { act: { sub: 'agent-2', act: { sub: 'agent-1', iss: AGENTS } } });
    expect((await call(server, byEarlier, 'for_agent'))?.structuredContent).toBeUndefined();
  });

  it('stays in the token of a user the host names, who is still that user', async () => {
    const server = await serverWith({ resolvePerson: () => ({ sub: 'user-7' }) });
    const token = await tokenFor(server, { act: ACTOR });
    expect(decodeJwtPayload(token)).toMatchObject({ sub: 'user-7', act: ACTOR });
  });
});
