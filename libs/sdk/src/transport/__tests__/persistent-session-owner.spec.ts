/**
 * A Durable Object's persistent MCP session (edge `createEdgeSessionDurableObject`)
 * is addressed by the `mcp-session-id` the client sends, a plain id that
 * `session:verify` cannot check against the caller's token. The session belongs
 * to the caller that opened it: another caller who presents its id is answered
 * as MCP answers an unknown session (404), on every method, and the owner's
 * session is left alone.
 *
 * Driven the way the Durable Object runs it: `runHttpRequestFlowWeb` with the
 * session's persistent server + transport.
 */
import 'reflect-metadata';

import { deriveTypedUser } from '@frontmcp/auth';
import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';
import { sha256Hex } from '@frontmcp/utils';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { sessionScopeIdentity } from '../../auth/session-scope-identity';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { persistentSessionCallerKey, type PersistentSessionOwnerStore } from '../persistent-session-owner';
import { runHttpRequestFlowWeb } from '../web-fetch-handler';
import { buildPersistentWebStandardMcp, type WebStandardMcpPair } from '../web-standard-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@Tool({ name: 'scope_identity', inputSchema: {} })
class ScopeIdentityTool extends ToolContext {
  async execute() {
    return { identity: sessionScopeIdentity(this.context) ?? 'none' };
  }
}

@Tool({ name: 'slow_note', inputSchema: {}, execution: { taskSupport: 'optional' } })
class SlowNoteTool extends ToolContext {
  async execute() {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return { note: 'done' };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool, ScopeIdentityTool, SlowNoteTool] })
class DeskApp {}

const PROTOCOL = '2025-06-18';

const servers: TestFetchServer[] = [];

afterAll(async () => {
  await disposeServers(servers);
});

async function persistentSession(
  auth: FrontMcpConfigInput['auth'] | undefined,
  sessionId: string,
  owner?: PersistentSessionOwnerStore,
  extra: Partial<FrontMcpConfigInput> = {},
): Promise<{ scope: Scope; pair: WebStandardMcpPair }> {
  const server = await createTestFetchServer({
    info: { name: 'persistent-session-owner', version: '1.0.0' },
    apps: [DeskApp],
    ...(auth ? { auth } : {}),
    ...extra,
  });
  servers.push(server);
  const scope = server.instance.getScopes()[0] as Scope;
  return { scope, pair: await buildPersistentWebStandardMcp(scope, { sessionId, owner }) };
}

type Send = (method: 'GET' | 'POST' | 'DELETE', token: string | undefined, body?: unknown) => Promise<Response>;

function sender(scope: Scope, pair: WebStandardMcpPair, sessionId: string, protocol = PROTOCOL): Send {
  return async (method, token, body) => {
    const headers: Record<string, string> = {
      accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
      'mcp-protocol-version': protocol,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (token) headers['authorization'] = `Bearer ${token}`;
    const isInitialize = (body as { method?: string } | undefined)?.method === 'initialize';
    if (!isInitialize) headers['mcp-session-id'] = sessionId;
    const response = await runHttpRequestFlowWeb(
      scope,
      new Request('http://localhost/', {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
      { persistent: pair },
    );
    if (!response) throw new Error('the flow produced no response');
    return response;
  };
}

/** Initialize the session as its owner would. */
async function open(send: Send, token: string | undefined, protocol = PROTOCOL): Promise<void> {
  const init = await send('POST', token, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: protocol, capabilities: {}, clientInfo: { name: 'owner', version: '1.0.0' } },
  });
  expect(init.status).toBe(200);
  await init.body?.cancel();
  const initialized = await send('POST', token, { jsonrpc: '2.0', method: 'notifications/initialized' });
  expect(initialized.status).toBe(202);
}

async function listTools(send: Send, token: string | undefined): Promise<Response> {
  return send('POST', token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
}

/** A `tools/call` of `ping` under MCP 2026-07-28, which carries no session of its own, sent with the session's id. */
async function callPing2026(
  scope: Scope,
  pair: WebStandardMcpPair,
  sessionId: string,
  token: string,
): Promise<Response> {
  const response = await runHttpRequestFlowWeb(
    scope,
    new Request('http://localhost/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': PROTOCOL_2026_07_28,
        'mcp-method': 'tools/call',
        'mcp-name': 'ping',
        'mcp-session-id': sessionId,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'ping',
          arguments: {},
          _meta: {
            [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
            [MCP_20260728_META.clientInfo]: { name: 'caller', version: '1.0.0' },
            [MCP_20260728_META.clientCapabilities]: {},
          },
        },
      }),
    }),
    { persistent: pair },
  );
  if (!response) throw new Error('the flow produced no response');
  return response;
}

async function expectSessionNotFound(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  const body = (await response.json()) as { error?: { code?: number; message?: string } };
  expect(body.error).toMatchObject({ code: -32600, message: 'Session not found', data: { code: 'SESSION_NOT_FOUND' } });
}

describe('persistent session ownership', () => {
  let issuer: TestJwtIssuer;

  beforeAll(async () => {
    issuer = await createTestJwtIssuer();
  });

  const transparent = (): FrontMcpConfigInput['auth'] => ({
    mode: 'transparent',
    provider: issuer.issuer,
    providerConfig: { jwks: issuer.jwks },
    requireAudience: false,
  });

  it('serves the caller that opened the session', async () => {
    const { scope, pair } = await persistentSession(transparent(), 'sess-owner');
    const send = sender(scope, pair, 'sess-owner');
    const nour = await issuer.sign({}, 'nour');
    await open(send, nour);

    const response = await listTools(send, nour);

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"ping"');
  });

  it('answers another caller as an unknown session, on POST, GET and DELETE', async () => {
    const { scope, pair } = await persistentSession(transparent(), 'sess-stranger');
    const send = sender(scope, pair, 'sess-stranger');
    const nour = await issuer.sign({}, 'nour');
    const mallory = await issuer.sign({}, 'mallory');
    await open(send, nour);

    await expectSessionNotFound(await listTools(send, mallory));
    await expectSessionNotFound(await send('GET', mallory));
    await expectSessionNotFound(await send('DELETE', mallory));

    // The owner's session is untouched.
    const after = await listTools(send, nour);
    expect(after.status).toBe(200);
    expect(await after.text()).toContain('"ping"');
  });

  it('keeps serving the same user after a token refresh', async () => {
    const { scope, pair } = await persistentSession(transparent(), 'sess-refresh');
    const send = sender(scope, pair, 'sess-refresh');
    await open(send, await issuer.sign({}, 'nour'));

    const refreshed = await issuer.sign({ refreshed: true }, 'nour');
    const response = await listTools(send, refreshed);

    expect(response.status).toBe(200);
  });

  it('lets the owner end the session', async () => {
    const { scope, pair } = await persistentSession(transparent(), 'sess-delete');
    const send = sender(scope, pair, 'sess-delete');
    const nour = await issuer.sign({}, 'nour');
    await open(send, nour);

    const response = await send('DELETE', nour);

    expect(response.status).toBe(200);
  });

  it('answers another caller as an unknown session under MCP 2026-07-28 too', async () => {
    const { scope, pair } = await persistentSession(transparent(), 'sess-2026');
    const send = sender(scope, pair, 'sess-2026');
    const nour = await issuer.sign({}, 'nour');
    const mallory = await issuer.sign({}, 'mallory');
    await open(send, nour);

    await expectSessionNotFound(await callPing2026(scope, pair, 'sess-2026', mallory));

    const owner = await callPing2026(scope, pair, 'sess-2026', nour);
    expect(owner.status).toBe(200);
  });

  it('records the owner in the session store when the session is claimed', async () => {
    const save = jest.fn(async () => undefined);
    const { scope, pair } = await persistentSession(transparent(), 'sess-store', { initial: undefined, save });
    const nour = await issuer.sign({}, 'nour');

    await open(sender(scope, pair, 'sess-store'), nour);

    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      persistentSessionCallerKey({ token: nour, user: { iss: issuer.issuer, sub: 'nour' } } as never),
    );
  });

  it('keeps the recorded owner when the session is rebuilt, as after a Durable Object eviction', async () => {
    const nourKey = persistentSessionCallerKey({ token: 'x', user: { iss: issuer.issuer, sub: 'nour' } } as never);
    const { scope, pair } = await persistentSession(transparent(), 'sess-rebuilt', {
      initial: nourKey,
      save: async () => undefined,
    });
    const send = sender(scope, pair, 'sess-rebuilt');

    // A stranger reaching the rebuilt instance first can't claim the session.
    const strangerInit = await send('POST', await issuer.sign({}, 'mallory'), {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'mallory', version: '1.0.0' } },
    });
    await expectSessionNotFound(strangerInit);

    // Its owner can open it again.
    await open(send, await issuer.sign({}, 'nour'));
  });

  it('in public mode, has no caller identity to bind, so the session id stays the credential', async () => {
    const { scope, pair } = await persistentSession(undefined, 'sess-public');
    const send = sender(scope, pair, 'sess-public');
    await open(send, undefined);

    const response = await listTools(send, undefined);

    expect(response.status).toBe(200);
  });
});

/** The JSON-RPC message of a response, whether it came as JSON or as one SSE event. */
async function readMessage(response: Response): Promise<{ result?: Record<string, unknown>; error?: unknown }> {
  const text = await response.text();
  const data = text.includes('data:')
    ? text
        .split('\n')
        .find((line) => line.startsWith('data:'))
        ?.slice(5)
    : text;
  return JSON.parse(data ?? '{}');
}

describe('persistent session ownership with auth.tenant', () => {
  const TASKS_PROTOCOL = '2025-11-25';
  let issuer: TestJwtIssuer;

  beforeAll(async () => {
    issuer = await createTestJwtIssuer();
  });

  const tenantAuth = (): FrontMcpConfigInput['auth'] =>
    ({
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      requireAudience: false,
      tenant: 'org_id',
    }) as FrontMcpConfigInput['auth'];

  const nourAt = (orgId: string) => issuer.sign({ org_id: orgId }, 'nour');

  const callTool = (send: Send, token: string, name: string, extra: Record<string, unknown> = {}) =>
    send('POST', token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: {}, ...extra } });

  it('serves the same user under the tenant that opened the session', async () => {
    const { scope, pair } = await persistentSession(tenantAuth(), 'tenant-owner');
    const send = sender(scope, pair, 'tenant-owner');
    await open(send, await nourAt('acme'));

    const response = await listTools(send, await nourAt('acme'));

    expect(response.status).toBe(200);
  });

  it('answers the same user from another tenant as an unknown session, on POST, GET and DELETE', async () => {
    const { scope, pair } = await persistentSession(tenantAuth(), 'tenant-other');
    const send = sender(scope, pair, 'tenant-other');
    const acme = await nourAt('acme');
    const globex = await nourAt('globex');
    await open(send, acme);

    await expectSessionNotFound(await listTools(send, globex));
    await expectSessionNotFound(await callTool(send, globex, 'ping'));
    await expectSessionNotFound(await send('GET', globex));
    await expectSessionNotFound(await send('DELETE', globex));

    const after = await listTools(send, acme);
    expect(after.status).toBe(200);
  });

  it('answers the same user from another tenant as an unknown session under MCP 2026-07-28', async () => {
    const { scope, pair } = await persistentSession(tenantAuth(), 'tenant-2026');
    await open(sender(scope, pair, 'tenant-2026'), await nourAt('acme'));

    await expectSessionNotFound(await callPing2026(scope, pair, 'tenant-2026', await nourAt('globex')));

    const owner = await callPing2026(scope, pair, 'tenant-2026', await nourAt('acme'));
    expect(owner.status).toBe(200);
  });

  it("keeps the session's tasks to its tenant: tasks/list, tasks/get, tasks/result, tasks/cancel and tasks/update", async () => {
    const { scope, pair } = await persistentSession(tenantAuth(), 'tenant-tasks', undefined, {
      tasks: { enabled: true },
    } as Partial<FrontMcpConfigInput>);
    const send = sender(scope, pair, 'tenant-tasks', TASKS_PROTOCOL);
    const acme = await nourAt('acme');
    const globex = await nourAt('globex');
    await open(send, acme, TASKS_PROTOCOL);
    const created = await readMessage(await callTool(send, acme, 'slow_note', { task: {} }));
    const taskId = (created.result?.['task'] as { taskId?: string } | undefined)?.taskId;
    expect(taskId).toEqual(expect.any(String));

    const rpc = (method: string, params: Record<string, unknown>) =>
      send('POST', globex, { jsonrpc: '2.0', id: 4, method, params });
    await expectSessionNotFound(await rpc('tasks/list', {}));
    await expectSessionNotFound(await rpc('tasks/get', { taskId }));
    await expectSessionNotFound(await rpc('tasks/result', { taskId }));
    await expectSessionNotFound(await rpc('tasks/cancel', { taskId }));
    await expectSessionNotFound(await rpc('tasks/update', { taskId, inputResponses: {} }));

    const ownerList = await readMessage(
      await send('POST', acme, { jsonrpc: '2.0', id: 5, method: 'tasks/list', params: {} }),
    );
    expect(JSON.stringify(ownerList.result)).toContain(taskId as string);
    await send('POST', acme, { jsonrpc: '2.0', id: 6, method: 'tasks/cancel', params: { taskId } });
  });

  it("keeps the session's session-scoped storage to its tenant", async () => {
    const { scope, pair } = await persistentSession(tenantAuth(), 'tenant-storage');
    const send = sender(scope, pair, 'tenant-storage');
    const acme = await nourAt('acme');
    await open(send, acme);
    const owner = await readMessage(await callTool(send, acme, 'scope_identity'));
    expect(owner.result?.['structuredContent']).toEqual({ identity: 'tenant-principal:acme:principal:nour' });

    await expectSessionNotFound(await callTool(send, await nourAt('globex'), 'scope_identity'));
  });

  it('keeps the recorded tenant owner when the session is rebuilt, as after a Durable Object eviction', async () => {
    const acmeKey = persistentSessionCallerKey({
      token: 'x',
      user: { iss: issuer.issuer, sub: 'nour' },
      tenant: 'acme',
    } as never);
    const { scope, pair } = await persistentSession(tenantAuth(), 'tenant-rebuilt', {
      initial: acmeKey,
      save: async () => undefined,
    });
    const send = sender(scope, pair, 'tenant-rebuilt');
    const initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'nour', version: '1.0.0' } },
    };

    await expectSessionNotFound(await send('POST', await nourAt('globex'), initialize));

    await open(send, await nourAt('acme'));
  });

  it('records the tenant with the owner when the session is claimed', async () => {
    const save = jest.fn(async () => undefined);
    const { scope, pair } = await persistentSession(tenantAuth(), 'tenant-store', { initial: undefined, save });

    await open(sender(scope, pair, 'tenant-store'), await nourAt('acme'));

    expect(save).toHaveBeenCalledWith(
      persistentSessionCallerKey({ token: 'x', user: { iss: issuer.issuer, sub: 'nour' }, tenant: 'acme' } as never),
    );
  });
});

describe('persistentSessionCallerKey', () => {
  const as = (user: Record<string, unknown> | undefined, token = 't') => ({ token, user }) as never;

  it('tells apart the same subject from two issuers', () => {
    expect(persistentSessionCallerKey(as({ iss: 'https://a.example', sub: 'nour' }))).not.toBe(
      persistentSessionCallerKey(as({ iss: 'https://b.example', sub: 'nour' })),
    );
  });

  it('binds the issuer session:verify derives from the verified token', () => {
    // `session:verify` builds `authorization.user` with `deriveTypedUser(jwtPayload)`, which keeps the
    // token's `iss`: two issuers' tokens for the same subject must not share a session.
    const fromIssuer = (iss: string) =>
      persistentSessionCallerKey({ token: `${iss}-token`, user: deriveTypedUser({ iss, sub: 'nour' }) } as never);

    expect(deriveTypedUser({ iss: 'https://a.example', sub: 'nour' }).iss).toBe('https://a.example');
    expect(fromIssuer('https://a.example')).not.toBe(fromIssuer('https://b.example'));
    expect(fromIssuer('https://a.example')).toBe(fromIssuer('https://a.example'));
  });

  it('keys a user of another issuer by that issuer (principalIssuer), not by the token issuer', () => {
    const own = as({ iss: 'https://mcp.example', sub: 'nour' }, 'own');
    const partner = {
      token: 'partner',
      user: { iss: 'https://mcp.example', sub: 'nour' },
      principalIssuer: 'https://p.example',
    };

    expect(persistentSessionCallerKey(partner as never)).not.toBe(persistentSessionCallerKey(own));
    expect(persistentSessionCallerKey(partner as never)).toBe(
      persistentSessionCallerKey(as({ iss: 'https://p.example', sub: 'nour' }, 'transparent')),
    );
  });

  it('keeps one key for a user across tokens', () => {
    expect(persistentSessionCallerKey(as({ iss: 'https://a.example', sub: 'nour' }, 'first'))).toBe(
      persistentSessionCallerKey(as({ iss: 'https://a.example', sub: 'nour' }, 'second')),
    );
  });

  it('tells apart the same subject of the same issuer in two tenants', () => {
    const at = (tenant: string) =>
      persistentSessionCallerKey({ token: 't', user: { iss: 'https://a.example', sub: 'nour' }, tenant } as never);

    expect(at('acme')).not.toBe(at('globex'));
    expect(at('acme')).not.toBe(persistentSessionCallerKey(as({ iss: 'https://a.example', sub: 'nour' })));
    expect(at('acme')).toBe(at('acme'));
  });

  it('keeps the key of a caller without a tenant as it was, so sessions opened before still match', () => {
    expect(persistentSessionCallerKey(as({ iss: 'https://a.example', sub: 'nour' }))).toBe(
      `sub:${sha256Hex(JSON.stringify(['https://a.example', 'nour']))}`,
    );
  });

  it('keys a caller without a real subject by its token, and one without either as nobody', () => {
    const anonymous = persistentSessionCallerKey(as({ sub: 'anon:1' }, 'token-1'));
    expect(anonymous).toMatch(/^token:/);
    expect(anonymous).not.toBe(persistentSessionCallerKey(as({ sub: 'anon:1' }, 'token-2')));
    expect(persistentSessionCallerKey({ token: '', user: undefined } as never)).toBeNull();
  });
});
