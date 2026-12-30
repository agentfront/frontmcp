/**
 * A server that accepts users of several issuers: how rules and event audiences name them (`future.qualifiedSubjects`),
 * which tenants an issuer may name (`auth.issuerTenants`), and what the server says at startup without them.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { qualifiedSubject } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';
import { generateStandardWebhookSecret } from '@frontmcp/utils';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { startWebhookHost, type WebhookHost } from '../../__test-utils__/helpers/webhook-host.helpers';
import { App, event, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import type EventRegistry from '../../event/event.registry';
import {
  acceptsOtherIssuers,
  SUBJECT_WITHOUT_ISSUER_WARNING,
  TENANT_OF_ANY_ISSUER_WARNING,
  warnAboutOtherIssuers,
} from '../other-issuers';

jest.setTimeout(30_000);

const ORIGIN = 'http://localhost';
const IDP = 'https://idp.example.com';
const PARTNER = 'https://partner.example.com';

@Tool({ name: 'own_1042', inputSchema: {}, authorities: { attributes: { match: { 'user.sub': '1042' } } } })
class OwnUserTool extends ToolContext {
  async execute() {
    return 'done';
  }
}

@Tool({
  name: 'partner_1042',
  inputSchema: {},
  authorities: { attributes: { match: { 'user.subject': '1042', 'user.principalIssuer': PARTNER } } },
})
class PartnerUserTool extends ToolContext {
  async execute() {
    return 'done';
  }
}

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return this.auth.user.sub;
  }
}

const noteAdded = event({ name: 'note.added', payloadSchema: z.object({ text: z.string() }) });

@App({ id: 'notes', name: 'Notes', tools: [OwnUserTool, PartnerUserTool, WhoAmITool], events: [noteAdded] })
class NotesApp {}

describe('a server that accepts users of several issuers', () => {
  let privateKey: CryptoKey;
  let publicJwk: JWK;
  let host: WebhookHost;
  const servers: TestFetchServer[] = [];

  beforeAll(async () => {
    const keys = await generateKeyPair('RS256');
    privateKey = keys.privateKey as CryptoKey;
    publicJwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    host = await startWebhookHost();
  });
  afterAll(async () => {
    await disposeServers(servers);
    await host.close();
  });

  async function start(auth: object = {}, future: FrontMcpConfigInput['future'] = {}): Promise<TestFetchServer> {
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [NotesApp],
      authorities: {},
      future,
      auth: {
        mode: 'transparent',
        provider: IDP,
        expectedAudience: ORIGIN,
        providerConfig: { jwks: { keys: [publicJwk] }, additionalIssuers: [PARTNER] },
        ...auth,
      } as FrontMcpConfigInput['auth'],
      events: { webhook: { unsafeAllowLocalCallbacks: true, allowedCallbacks: [host.urlOf('')] } },
    });
    servers.push(server);
    return server;
  }

  const tokenOf = (issuer: string, claims: Record<string, unknown> = {}) =>
    new SignJWT({ sub: '1042', scope: 'read', ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience(ORIGIN)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);

  async function ask(server: TestFetchServer, token: string, method: string, params: Record<string, unknown>) {
    return rpc20260728(server.handler, method, params, { headers: { authorization: `Bearer ${token}` } });
  }

  async function mayCall(server: TestFetchServer, issuer: string, tool: string): Promise<boolean> {
    const { message } = await ask(server, await tokenOf(issuer), 'tools/call', { name: tool, arguments: {} });
    return message.error === undefined && message.result?.['isError'] !== true;
  }

  async function reached(server: TestFetchServer, audience: { sub: string }): Promise<number> {
    for (const issuer of [IDP, PARTNER]) {
      const delivery = { mode: 'webhook', url: host.urlOf('hook'), secret: generateStandardWebhookSecret() };
      const { message } = await ask(server, await tokenOf(issuer), 'events/subscribe', {
        name: 'note.added',
        delivery,
      });
      expect(message.error).toBeUndefined();
    }
    const events = server.instance.getScopes()[0].events as EventRegistry;
    const published = await events.publisher?.publish(noteAdded, { text: 'hello' }, { audience });
    return published?.matched ?? 0;
  }

  it('matches user.sub by the subject alone without the setting, and lets a rule read the issuer', async () => {
    const server = await start();

    expect(await mayCall(server, IDP, 'own_1042')).toBe(true);
    expect(await mayCall(server, PARTNER, 'own_1042')).toBe(true);
    expect(await mayCall(server, IDP, 'partner_1042')).toBe(false);
    expect(await mayCall(server, PARTNER, 'partner_1042')).toBe(true);
    expect(await reached(server, { sub: '1042' })).toBe(2);
  });

  it('names the issuer in user.sub and in an audience with future.qualifiedSubjects', async () => {
    const server = await start({}, { qualifiedSubjects: true });

    expect(await mayCall(server, IDP, 'own_1042')).toBe(true);
    expect(await mayCall(server, PARTNER, 'own_1042')).toBe(false);
    expect(await mayCall(server, PARTNER, 'partner_1042')).toBe(true);
    expect(await reached(server, { sub: '1042' })).toBe(1);
    expect(await reached(server, { sub: qualifiedSubject('1042', { issuer: PARTNER }) })).toBe(1);
  });

  it('keeps this.auth.user.sub the subject alone', async () => {
    const server = await start({}, { qualifiedSubjects: true });
    const { message } = await ask(server, await tokenOf(PARTNER), 'tools/call', { name: 'whoami', arguments: {} });

    expect(JSON.stringify(message.result)).toContain('"1042"');
  });

  it('refuses a token whose issuer may not name its tenant, with auth.issuerTenants', async () => {
    const open = await start({ tenant: 'org' });
    const listed = await start({ tenant: 'org', issuerTenants: { [PARTNER]: ['globex'] } });
    const statusOf = async (server: TestFetchServer, issuer: string, org: string) => {
      const token = await tokenOf(issuer, { org });
      const answer = ask(server, token, 'tools/call', { name: 'whoami', arguments: {} });
      return answer.then(
        ({ status }) => status,
        (error: Error) => Number(/HTTP (\d+)/.exec(error.message)?.[1]),
      );
    };

    expect(await statusOf(open, PARTNER, 'acme')).toBe(200);
    expect(await statusOf(listed, PARTNER, 'acme')).toBe(401);
    expect(await statusOf(listed, PARTNER, 'globex')).toBe(200);
    expect(await statusOf(listed, IDP, 'acme')).toBe(200);
  });
});

describe('what the server says at startup', () => {
  const several = { mode: 'transparent', provider: IDP, providerConfig: { additionalIssuers: [PARTNER] } };

  function warningsFor(auth: object, metadata: object): string[] {
    const warn = jest.fn();
    warnAboutOtherIssuers({ auth: { options: auth }, metadata } as never, { warn } as never);
    return warn.mock.calls.map(([message]) => message);
  }

  it('names the settings of a server with several issuers, rules and tenants', () => {
    const rules = { authorities: { claimsMapping: { tenantId: 'org' } } };

    expect(warningsFor(several, rules)).toEqual([SUBJECT_WITHOUT_ISSUER_WARNING, TENANT_OF_ANY_ISSUER_WARNING]);
    expect(warningsFor({ ...several, tenant: 'org' }, {})).toEqual([TENANT_OF_ANY_ISSUER_WARNING]);
    expect(
      warningsFor({ ...several, tenant: 'org', issuerTenants: {} }, { ...rules, future: { qualifiedSubjects: true } }),
    ).toEqual([]);
  });

  it('says nothing to a server with one issuer, or without rules and tenants', () => {
    expect(warningsFor({ mode: 'transparent', provider: IDP, tenant: 'org' }, { authorities: {} })).toEqual([]);
    expect(warningsFor(several, {})).toEqual([]);
  });

  it('counts the provider that names the users of local mode', () => {
    const local = { mode: 'local', providers: [{ id: 'partner' }] };

    expect(acceptsOtherIssuers(local as never)).toBe(false);
    expect(acceptsOtherIssuers({ ...local, federatedAuth: { subjectFrom: 'provider' } } as never)).toBe(true);
    expect(acceptsOtherIssuers(undefined)).toBe(false);
  });
});
