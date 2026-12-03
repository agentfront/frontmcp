/**
 * Who a verified token speaks for (#1363): `this.auth.principal` tells a person from a machine (a client acting for
 * itself), the claims `auth_time`, `azp` and `client_id` are typed on the request's user, the auth options'
 * `principal` resolver decides where the provider marks machines another way, and an authorities rule can allow
 * people only through `user.principal`, on every transport.
 */
import 'reflect-metadata';

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { callToolWithToken, disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';

@Tool({ name: 'whoami', inputSchema: {} })
class WhoAmITool extends ToolContext {
  async execute() {
    return { principal: this.auth.principal, mode: this.auth.mode };
  }
}

@Tool({ name: 'people_only', inputSchema: {}, authorities: 'people' })
class PeopleOnlyTool extends ToolContext {
  async execute() {
    return { ran: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [WhoAmITool, PeopleOnlyTool] })
class DeskApp {}

const ORIGIN = 'https://desk.example.com';
const IDP = 'https://idp.example.com';

const servers: TestFetchServer[] = [];
let privateKey: CryptoKey;
let jwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey as CryptoKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
});

afterAll(async () => {
  await disposeServers(servers);
});

const authoritiesConfig = { profiles: { people: { attributes: { match: { 'user.principal': 'person' } } } } };

function transparentAuth(extra: Record<string, unknown> = {}): NonNullable<FrontMcpConfigInput['auth']> {
  return {
    mode: 'transparent',
    provider: IDP,
    expectedAudience: ORIGIN,
    providerConfig: { jwks: { keys: [jwk] } },
    ...extra,
  } as NonNullable<FrontMcpConfigInput['auth']>;
}

async function serverWith(
  extra: Record<string, unknown> = {},
  auth = transparentAuth(extra),
): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth,
    authorities: authoritiesConfig,
  });
  servers.push(server);
  return server;
}

const serviceAccountResolver = (claims: Readonly<Record<string, unknown>>) =>
  String(claims['preferred_username']).startsWith('service-account-') ? { kind: 'machine' as const } : undefined;

function idpToken(claims: Record<string, unknown>): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(IDP)
    .setAudience(ORIGIN)
    .setIssuedAt(1_800_000_000)
    .setExpirationTime('10m')
    .sign(privateKey);
}

/** What a tool call answers, as its structured content, or its error. */
async function call(server: TestFetchServer, name: string, token: string) {
  const { message } = await rpc20260728(
    server.handler,
    'tools/call',
    { name, arguments: {} },
    { headers: { authorization: `Bearer ${token}` } },
  );
  const result = message.result as { structuredContent?: Record<string, unknown>; isError?: boolean } | undefined;
  return { result, error: message.error };
}

describe('the principal of a verified token', () => {
  it('names a person who signed in, with their client and when they signed in', async () => {
    const server = await serverWith();
    const token = await idpToken({ sub: 'user-42', azp: 'desk-app', auth_time: 1_799_999_000 });

    const { result } = await call(server, 'whoami', token);

    expect(result?.structuredContent).toEqual({
      principal: { kind: 'person', sub: 'user-42', clientId: 'desk-app', authTime: 1_799_999_000 },
      mode: 'authenticated',
    });
  });

  it('names a machine for a client-credentials token, though its sub is set', async () => {
    const server = await serverWith();
    const token = await idpToken({ sub: 'sync@clients', gty: 'client-credentials', azp: 'sync' });

    const { result } = await call(server, 'whoami', token);

    expect(result?.structuredContent).toMatchObject({
      principal: { kind: 'machine', sub: 'sync@clients', clientId: 'sync', grantType: 'client_credentials' },
    });
  });

  it('reports when the person signed in only from auth_time, never from when the token was issued', async () => {
    const server = await serverWith();

    const { result } = await call(server, 'whoami', await idpToken({ sub: 'user-42' }));

    expect(result?.structuredContent).toEqual({ principal: { kind: 'person', sub: 'user-42' }, mode: 'authenticated' });
  });

  it("follows the auth options' principal resolver, given the claims and the detected principal", async () => {
    const seen: unknown[] = [];
    const server = await serverWith({
      principal: (claims: Readonly<Record<string, unknown>>, detected: unknown) => {
        seen.push(detected);
        return serviceAccountResolver(claims);
      },
    });
    const serviceAccount = await idpToken({ sub: 'f81d4fae', azp: 'sync', preferred_username: 'service-account-sync' });

    const { result } = await call(server, 'whoami', serviceAccount);

    expect(result?.structuredContent).toMatchObject({
      principal: { kind: 'machine', sub: 'f81d4fae', clientId: 'sync' },
    });
    expect(seen).toEqual([{ kind: 'person', sub: 'f81d4fae', clientId: 'sync' }]);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('directory unreachable');
      },
    ],
    ['rejects', async () => Promise.reject(new Error('directory unreachable'))],
    ['answers a bare kind', () => 'machine'],
    ['answers a kind FrontMCP does not know', () => ({ kind: 'service' })],
  ])(
    'serves the caller as anonymous when the resolver %s, so a rule for people refuses it',
    async (_label, principal) => {
      const server = await serverWith({ principal });
      const token = await idpToken({ sub: 'user-42' });

      const whoami = await call(server, 'whoami', token);
      const peopleOnly = await call(server, 'people_only', token);

      expect(whoami.result?.structuredContent).toEqual({
        principal: { kind: 'anonymous', sub: 'user-42' },
        mode: 'authenticated',
      });
      expect(JSON.stringify(peopleOnly)).toContain("'user.principal' expected 'person' but got 'anonymous'");
    },
  );

  it('follows a resolver that calls a signed-in caller anonymous', async () => {
    const server = await serverWith({ principal: () => ({ kind: 'anonymous' }) });

    const { result } = await call(server, 'whoami', await idpToken({ sub: 'guest-7', azp: 'desk-app' }));

    expect(result?.structuredContent).toMatchObject({ principal: { kind: 'anonymous', sub: 'guest-7' } });
  });

  it('answers 401 to a provider token whose subject is in the anon: namespace when the server admits no anonymous caller', async () => {
    const unset = await serverWith();
    const off = await serverWith({ allowAnonymous: false });
    const token = await idpToken({ sub: 'anon:guest-7' });

    for (const server of [unset, off]) {
      const answer = await callToolWithToken(server.handler, 'whoami', token);

      expect(answer.status).toBe(401);
      expect(answer.wwwAuthenticate).toContain('invalid_token');
    }
  });

  it('serves a provider token whose subject is in the anon: namespace as anonymous when the server admits anonymous callers', async () => {
    const server = await serverWith({ allowAnonymous: true });

    const { result } = await call(server, 'whoami', await idpToken({ sub: 'anon:guest-7' }));

    expect(result?.structuredContent).toMatchObject({ principal: { kind: 'anonymous' }, mode: 'public' });
  });

  it('names a static key caller a machine', async () => {
    const server = await serverWith({}, { mode: 'static', tokens: ['sk-desk-static-key-0001'] } as never);

    const whoami = await call(server, 'whoami', 'sk-desk-static-key-0001');
    const peopleOnly = await call(server, 'people_only', 'sk-desk-static-key-0001');

    expect(whoami.result?.structuredContent).toMatchObject({ principal: { kind: 'machine' }, mode: 'authenticated' });
    expect(JSON.stringify(peopleOnly)).toContain("'user.principal' expected 'person' but got 'machine'");
  });

  it('reads the mode of an anonymous caller as public', async () => {
    const server = await serverWith({}, { mode: 'public' } as never);

    const { result } = await call(server, 'whoami', '');

    expect(result?.structuredContent).toMatchObject({ principal: { kind: 'anonymous' }, mode: 'public' });
  });

  it("lets an authorities profile allow people only, with match: { 'user.principal': 'person' }", async () => {
    const server = await serverWith();

    const person = await call(server, 'people_only', await idpToken({ sub: 'user-42' }));
    const machine = await call(server, 'people_only', await idpToken({ sub: 'sync', client_id: 'sync' }));

    expect(person.result?.structuredContent).toEqual({ ran: true });
    expect(JSON.stringify(machine)).toContain("'user.principal' expected 'person' but got 'machine'");
  });

  it('refuses a principal option that is not a function', async () => {
    await expect(serverWith({ principal: 'machine' })).rejects.toThrow('auth.principal must be a function');
  });
});

describe('the principal on the session transports of the Node server', () => {
  let node: http.Server;
  let base: string;

  beforeAll(async () => {
    const handler = await FrontMcpInstance.createHandler({
      info: { name: 'desk-node', version: '1.0.0' },
      logging: { level: LogLevel.Off },
      apps: [DeskApp],
      auth: transparentAuth({ principal: serviceAccountResolver }),
      authorities: authoritiesConfig,
    });
    node = http.createServer(handler as http.RequestListener);
    await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(node.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      node.close(() => resolve());
      node.closeAllConnections();
    });
  });

  /** The answers of a streamable HTTP session (2025-06-18) to each request, as JSON-RPC messages. */
  async function streamableSession(token: string, calls: string[]): Promise<Array<Record<string, unknown>>> {
    let sessionId = '';
    const answers: Array<Record<string, unknown>> = [];
    const requests = [
      {
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      },
      ...calls.map((name) => ({ method: 'tools/call', params: { name, arguments: {} } })),
    ];
    for (const [id, request] of requests.entries()) {
      const response = await fetch(`${base}/`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
          authorization: `Bearer ${token}`,
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, ...request }),
      });
      sessionId ||= response.headers.get('mcp-session-id') ?? '';
      const text = await response.text();
      const data = text.trimStart().startsWith('{') ? text : text.split('\n').find((line) => line.startsWith('data:'));
      answers.push(JSON.parse(data?.replace(/^data:/, '') ?? '{}'));
    }
    return answers.slice(1);
  }

  it('follows the resolver in a streamable HTTP session, as under MCP 2026-07-28', async () => {
    const machine = await idpToken({ sub: 'f81d4fae', azp: 'sync', preferred_username: 'service-account-sync' });
    const person = await idpToken({ sub: 'user-42', azp: 'desk-app' });

    const [machineWhoami, machinePeopleOnly] = await streamableSession(machine, ['whoami', 'people_only']);
    const [personPeopleOnly] = await streamableSession(person, ['people_only']);

    expect(machineWhoami['result']).toMatchObject({ structuredContent: { principal: { kind: 'machine' } } });
    expect(JSON.stringify(machinePeopleOnly)).toContain("'user.principal' expected 'person' but got 'machine'");
    expect(personPeopleOnly['result']).toMatchObject({ structuredContent: { ran: true } });
  });
});
