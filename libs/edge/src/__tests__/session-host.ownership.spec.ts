/**
 * Stateful MCP on Workers end to end: the worker's session router, the
 * Durable Object class, and the real SDK (`http:request` flow + persistent
 * transport). The router addresses the Durable Object by the `mcp-session-id`
 * the client sends, so the session must refuse anyone but the caller that
 * opened it: another caller who presents its id is answered as an unknown
 * session (404), and the owner's session carries on. An object starts for the
 * `initialize` of a caller the Worker's own flow admitted, and for no other request.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { DpopKey } from '@frontmcp/auth';
import { App, createWebFetchHandler, FrontMcpInstance, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

import { createEdgeSessionDurableObject, createEdgeSessionRouter } from '../session-host';
import { type DurableObjectStorageLike } from '../session-storage';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

const ISSUER = 'https://auth.example.com';
const PROTOCOL = '2025-06-18';

/** The scope a Durable Object serves (as `createEdgeSessionDurableObject` types it). */
type Scope = Awaited<ReturnType<Parameters<typeof createEdgeSessionDurableObject>[0]>>;

let signToken: (sub: string, claims?: Record<string, unknown>) => Promise<string>;
let jwks: { keys: JWK[] };
let instance: FrontMcpInstance;
let tenantInstance: FrontMcpInstance;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] };
  signToken = (sub, claims = {}) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
  instance = await FrontMcpInstance.createForGraph({
    info: { name: 'edge-sessions', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    auth: { mode: 'transparent', provider: ISSUER, providerConfig: { jwks }, requireAudience: false },
  } as never);
  tenantInstance = await FrontMcpInstance.createForGraph({
    info: { name: 'edge-tenant-sessions', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    auth: { mode: 'transparent', provider: ISSUER, providerConfig: { jwks }, requireAudience: false, tenant: 'org_id' },
  } as never);
});

/** A Durable Object's `state`, with the storage a real one keeps across instances of the same object. */
function durableState(): { storage: DurableObjectStorageLike } {
  const values = new Map<string, unknown>();
  return {
    storage: {
      get: async (key) => (values.has(key) ? structuredClone(values.get(key)) : undefined),
      put: async (key, value) => {
        values.set(key, structuredClone(value));
      },
      delete: async (keys) => {
        for (const key of [keys].flat()) values.delete(key);
      },
      deleteAll: async () => values.clear(),
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
    },
  };
}

/**
 * A Worker `env` whose Durable Object namespace keeps one real instance per session name, with
 * storage per name. `evict()` drops every instance, as Cloudflare does, and keeps their storage.
 */
function workerEnv(served: FrontMcpInstance = instance): {
  SESSIONS: unknown;
  scope: Scope;
  objects: Map<string, unknown>;
  evict(): void;
} {
  const scope = served.getScopes()[0] as unknown as Scope;
  const SessionObject = createEdgeSessionDurableObject(
    async () => scope,
    () => undefined,
  );
  const objects = new Map<string, InstanceType<typeof SessionObject>>();
  const states = new Map<string, ReturnType<typeof durableState>>();
  const env = {
    SESSIONS: {
      idFromName: (name: string) => name,
      get: (id: unknown) => {
        const name = String(id);
        let object = objects.get(name);
        if (!object) {
          let state = states.get(name);
          if (!state) {
            state = durableState();
            states.set(name, state);
          }
          object = new SessionObject(state, env);
          objects.set(name, object);
        }
        return object;
      },
    },
    scope,
    objects,
    evict: () => objects.clear(),
  };
  return env;
}

type WorkerEnv = ReturnType<typeof workerEnv>;

async function send(
  env: WorkerEnv,
  token: string,
  init: { method: 'GET' | 'POST' | 'DELETE'; sessionId?: string; body?: unknown; headers?: Record<string, string> },
): Promise<Response> {
  const handler = createWebFetchHandler(env.scope, { sessionRouter: createEdgeSessionRouter('SESSIONS') });
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: init.method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
    'mcp-protocol-version': PROTOCOL,
    ...init.headers,
  };
  if (init.sessionId) headers['mcp-session-id'] = init.sessionId;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  return handler(
    new Request('https://worker.example.com/', {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    }),
    undefined,
    env,
  );
}

async function openSession(env: WorkerEnv, token: string): Promise<string> {
  const init = await send(env, token, {
    method: 'POST',
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'owner', version: '1.0.0' } },
    },
  });
  expect(init.status).toBe(200);
  const sessionId = init.headers.get('mcp-session-id') ?? '';
  expect(sessionId).not.toBe('');
  await init.body?.cancel();
  const initialized = await send(env, token, {
    method: 'POST',
    sessionId,
    body: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  expect(initialized.status).toBe(202);
  return sessionId;
}

const toolsList = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

const initializeAs = (name: string) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name, version: '1.0.0' } },
});

describe('the Durable Object of a session', () => {
  it('starts for an initialize, also one that names a session the server did not issue', async () => {
    const env = workerEnv();
    const sessionId = await openSession(env, await signToken('nour'));
    expect([...env.objects.keys()]).toEqual([sessionId]);

    const renewed = await send(env, await signToken('nour'), {
      method: 'POST',
      sessionId: 'an-older-session',
      body: initializeAs('nour'),
    });

    expect(renewed.status).toBe(200);
    expect([...env.objects.keys()]).toEqual([sessionId, renewed.headers.get('mcp-session-id')]);
    await renewed.body?.cancel();
  });

  it('starts for no other request, which the Worker answers itself', async () => {
    const env = workerEnv();
    const nour = await signToken('nour');
    const answers = [
      await send(env, nour, { method: 'POST', sessionId: 'an-older-session', body: toolsList }),
      await send(env, nour, { method: 'GET', sessionId: 'an-older-session' }),
      await send(env, nour, { method: 'DELETE', sessionId: 'an-older-session' }),
      await send(env, nour, { method: 'POST', body: toolsList }),
      await send(env, 'no-token', { method: 'POST', body: initializeAs('nobody') }),
    ];

    expect(answers.map(({ status }) => status)).toEqual([404, 404, 404, 400, 401]);
    expect(env.objects.size).toBe(0);
  });

  it('serves MCP 2026-07-28, which has no sessions, without one', async () => {
    const env = workerEnv();
    const answer = await send(env, await signToken('nour'), {
      method: 'POST',
      headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' },
      body: {
        ...toolsList,
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'nour', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      },
    });

    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain('"ping"');
    expect(env.objects.size).toBe(0);
  });

  it('takes a DPoP proof once, for the Worker and the objects together', async () => {
    const dpopInstance = await FrontMcpInstance.createForGraph({
      info: { name: 'edge-dpop-sessions', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      auth: { mode: 'transparent', provider: ISSUER, providerConfig: { jwks }, requireAudience: false, dpop: {} },
    } as never);
    const env = workerEnv(dpopInstance);
    const key = await DpopKey.generate();
    const token = await signToken('nour', { cnf: { jkt: key.thumbprint } });
    const headers = {
      authorization: `DPoP ${token}`,
      dpop: await key.proof('POST', 'https://worker.example.com/', { accessToken: token }),
    };

    const opened = await send(env, token, { method: 'POST', headers, body: initializeAs('nour') });
    const sentAgain = await send(env, token, { method: 'POST', headers, body: initializeAs('nour') });

    expect([opened.status, sentAgain.status]).toEqual([200, 401]);
    await opened.body?.cancel();
    await dpopInstance.shutdown();
  });
});

describe('throttle.global', () => {
  it('counts the request that opens a session once, for the Worker and the object together', async () => {
    const limited = await FrontMcpInstance.createForGraph({
      info: { name: 'edge-limited-sessions', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      auth: { mode: 'transparent', provider: ISSUER, providerConfig: { jwks }, requireAudience: false },
      throttle: { enabled: true, global: { maxRequests: 2, windowMs: 60_000, partitionBy: 'global' } },
    } as never);
    const env = workerEnv(limited);
    const nour = await signToken('nour');
    const statuses: number[] = [];
    for (let request = 0; request < 3; request++) {
      const opened = await send(env, nour, { method: 'POST', body: initializeAs('nour') });
      statuses.push(opened.status);
      await opened.body?.cancel();
    }

    expect(statuses).toEqual([200, 200, 429]);
    await limited.shutdown();
  });

  it("counts a caller's requests over all its sessions, each once, and another caller's apart from them", async () => {
    // The Worker and the objects serve one scope here, so they count in one store, as with a shared throttle.storage
    const limited = await FrontMcpInstance.createForGraph({
      info: { name: 'edge-limited-callers', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
      auth: { mode: 'transparent', provider: ISSUER, providerConfig: { jwks }, requireAudience: false },
      throttle: { enabled: true, global: { maxRequests: 8, windowMs: 60_000, partitionBy: 'caller' } },
    } as never);
    const env = workerEnv(limited);
    const [nour, dana] = [await signToken('nour'), await signToken('dana')];
    // Opening a session takes two requests, `initialize` and `notifications/initialized`
    const sessions = [await openSession(env, nour), await openSession(env, nour)];
    const danas = await openSession(env, dana);
    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
    const statusOf = async (token: string, sessionId: string) => {
      const answer = await send(env, token, { method: 'POST', sessionId, body: list });
      await answer.body?.cancel();
      return answer.status;
    };

    const statuses: number[] = [];
    for (let request = 0; request < 6; request++) statuses.push(await statusOf(nour, sessions[request % 2]));

    expect(statuses).toEqual([200, 200, 200, 200, 429, 429]);
    expect(await statusOf(dana, danas)).toBe(200);
    await limited.shutdown();
  });
});

describe('Durable Object session ownership', () => {
  it('refuses another caller who presents the session id, on POST, GET and DELETE', async () => {
    const env = workerEnv();
    const nour = await signToken('nour');
    const mallory = await signToken('mallory');
    const sessionId = await openSession(env, nour);

    for (const method of ['POST', 'GET', 'DELETE'] as const) {
      const response = await send(env, mallory, {
        method,
        sessionId,
        ...(method === 'POST' ? { body: toolsList } : {}),
      });
      expect(response.status).toBe(404);
      expect(((await response.json()) as { error?: { message?: string } }).error?.message).toBe('Session not found');
    }

    const ownerCall = await send(env, nour, { method: 'POST', sessionId, body: toolsList });
    expect(ownerCall.status).toBe(200);
    expect(await ownerCall.text()).toContain('"ping"');
  });

  it('keeps refusing another caller after the Durable Object is evicted and rebuilt', async () => {
    const env = workerEnv();
    const nour = await signToken('nour');
    const mallory = await signToken('mallory');
    const sessionId = await openSession(env, nour);

    env.evict();

    // The rebuilt instance has a fresh transport; a stranger's initialize with the id must not claim it.
    const initialize = (name: string) => ({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name, version: '1.0.0' } },
    });
    const stranger = await send(env, mallory, { method: 'POST', sessionId, body: initialize('mallory') });
    expect(stranger.status).toBe(404);
    expect(((await stranger.json()) as { error?: { message?: string } }).error?.message).toBe('Session not found');

    const owner = await send(env, nour, { method: 'POST', sessionId, body: initialize('nour') });
    expect(owner.status).not.toBe(404);
    await owner.body?.cancel();
  });

  it('lets the owner end its session', async () => {
    const env = workerEnv();
    const nour = await signToken('nour');
    const sessionId = await openSession(env, nour);

    const response = await send(env, nour, { method: 'DELETE', sessionId });

    expect(response.status).toBe(200);
  });
});

describe('Durable Object session ownership with auth.tenant', () => {
  const acme = () => signToken('nour', { org_id: 'acme' });
  const globex = () => signToken('nour', { org_id: 'globex' });

  it('refuses the same user from another tenant who presents the session id, on POST, GET and DELETE', async () => {
    const env = workerEnv(tenantInstance);
    const sessionId = await openSession(env, await acme());

    for (const method of ['POST', 'GET', 'DELETE'] as const) {
      const response = await send(env, await globex(), {
        method,
        sessionId,
        ...(method === 'POST' ? { body: toolsList } : {}),
      });
      expect(response.status).toBe(404);
      expect(((await response.json()) as { error?: { message?: string } }).error?.message).toBe('Session not found');
    }

    const ownerCall = await send(env, await acme(), { method: 'POST', sessionId, body: toolsList });
    expect(ownerCall.status).toBe(200);
    await ownerCall.body?.cancel();
  });

  it('keeps refusing the other tenant after the Durable Object is evicted and rebuilt', async () => {
    const env = workerEnv(tenantInstance);
    const sessionId = await openSession(env, await acme());

    env.evict();

    const initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'nour', version: '1.0.0' } },
    };
    const other = await send(env, await globex(), { method: 'POST', sessionId, body: initialize });
    expect(other.status).toBe(404);
    await other.body?.cancel();

    const owner = await send(env, await acme(), { method: 'POST', sessionId, body: initialize });
    expect(owner.status).not.toBe(404);
    await owner.body?.cancel();
  });
});
