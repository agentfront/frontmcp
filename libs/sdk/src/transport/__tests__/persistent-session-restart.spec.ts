/**
 * A persistent MCP session after its Durable Object restarted: a new server and transport, built with what the
 * object's storage kept. Driven the way the object runs it, `runHttpRequestFlowWeb` with the session's pair.
 */
import 'reflect-metadata';

import { type McpServer } from '@frontmcp/protocol';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  Resource,
  ResourceContext,
  Skill,
  SkillContext,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
} from '../../common';
import { MAX_RESOURCE_SUBSCRIPTIONS } from '../../notification/notification.service';
import { type Scope } from '../../scope/scope.instance';
import { type PersistentSession, type PersistentSessionStateStore } from '../persistent-session-state';
import { runHttpRequestFlowWeb } from '../web-fetch-handler';
import { buildPersistentWebStandardMcp } from '../web-standard-mcp';

const PROTOCOL = '2025-06-18';
const SESSION_ID = 'restarted-session';
const WORKER_ENV = { REGION: 'eu' };

const servers: TestFetchServer[] = [];
let issuer: TestJwtIssuer;

beforeAll(async () => {
  issuer = await createTestJwtIssuer();
});

afterAll(async () => {
  await disposeServers(servers);
});

@Tool({ name: 'add_order', inputSchema: {} })
class AddOrderTool extends ToolContext {
  async execute() {
    this.notifyResourceUpdated('orders://open');
    return { added: true };
  }
}

@Tool({ name: 'cancel_orders', inputSchema: {} })
class CancelOrdersTool extends ToolContext {
  async execute() {
    return { cancelled: true };
  }
}

@Resource({ name: 'orders', uri: 'orders://open', mimeType: 'text/plain' })
class OpenOrdersResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, mimeType: 'text/plain', text: 'none' }] };
  }
}

@Skill({ name: 'take-orders', description: 'Take orders', instructions: 'Add each order.', tools: ['add_order'] })
class TakeOrdersSkill extends SkillContext {}

const counter = { id: 'counter', name: 'Counter', tools: [AddOrderTool, CancelOrdersTool] };

@App({ ...counter, resources: [OpenOrdersResource], skills: [TakeOrdersSkill] })
class CounterApp {}

@App({ ...counter, resources: [OpenOrdersResource] })
class CounterWithoutSkillsApp {}

/** What a Durable Object's storage keeps of a session, across the instances of the object. */
interface Kept {
  owner?: string | null;
  state?: string;
  /** The longest state the storage takes. */
  maxStateLength?: number;
  /** What the storage waits for before it takes a state. */
  storageReady?: Promise<void>;
}

interface Instance {
  scope: Scope;
  mcpServer: McpServer;
  session?: PersistentSession;
  saves: string[];
  send(method: 'GET' | 'POST' | 'DELETE', sub: string, body?: unknown): Promise<Response>;
  call(sub: string, method: string, params?: Record<string, unknown>): Promise<RpcAnswer>;
}

interface RpcAnswer {
  status: number;
  result?: Record<string, unknown> & { isError?: boolean };
  error?: { code: number; message: string };
}

/** Starts an instance of the session's object: a new server, transport and memory, on what was kept. */
async function startInstance(kept: Kept, app: unknown = CounterApp): Promise<Instance> {
  const server = await createTestFetchServer({
    info: { name: 'persistent-restart', version: '1.0.0' },
    apps: [app],
    auth: {
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      requireAudience: false,
    },
  } as FrontMcpConfigInput);
  servers.push(server);
  const scope = server.instance.getScopes()[0] as Scope;
  const saves: string[] = [];
  let isGone = false;
  const state: PersistentSessionStateStore = {
    initial: kept.state,
    get isGone() {
      return isGone;
    },
    save: async (newState) => {
      if (newState.length > (kept.maxStateLength ?? Infinity)) throw new Error('the value is too large');
      await kept.storageReady;
      saves.push(newState);
      kept.state = newState;
    },
    renew: async () => undefined,
    forget: async () => {
      isGone = true;
      delete kept.owner;
      delete kept.state;
    },
  };
  const pair = await buildPersistentWebStandardMcp(scope, {
    sessionId: SESSION_ID,
    owner: {
      initial: kept.owner,
      save: async (callerKey) => {
        kept.owner = callerKey;
      },
    },
    state,
  });
  const send: Instance['send'] = async (method, sub, body) => {
    const response = await runHttpRequestFlowWeb(
      scope,
      new Request('http://localhost/', {
        method,
        headers: {
          accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL,
          'mcp-session-id': SESSION_ID,
          authorization: `Bearer ${await issuer.sign({}, sub)}`,
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
      { persistent: pair, env: WORKER_ENV },
    );
    if (!response) throw new Error('the flow produced no response');
    return response;
  };
  return {
    scope,
    mcpServer: pair.mcpServer as unknown as McpServer,
    session: pair.session,
    saves,
    send,
    async call(sub, method, params = {}) {
      const response = await send('POST', sub, { jsonrpc: '2.0', id: 7, method, params });
      const text = await response.text();
      const data = text.split('\n').find((line) => line.startsWith('data:'));
      return { status: response.status, ...JSON.parse(data ? data.slice('data:'.length) : text) };
    },
  };
}

const toolsList = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: PROTOCOL,
    capabilities: { roots: { listChanged: true }, elicitation: { form: {} } },
    clientInfo: { name: 'claude-desktop', version: '1.2.3', title: 'Claude' },
  },
};

async function initializeAs(instance: Instance, sub: string): Promise<number> {
  const opened = await instance.send('POST', sub, initialize);
  await opened.text();
  return opened.status;
}

/** A session of `nour`, and what is kept of it when its instance is gone. */
async function openedSession(use?: (instance: Instance) => Promise<void>, app?: unknown): Promise<Kept> {
  const kept: Kept = {};
  const instance = await startInstance(kept, app);
  expect(await initializeAs(instance, 'nour')).toBe(200);
  await instance.send('POST', 'nour', { jsonrpc: '2.0', method: 'notifications/initialized' });
  await use?.(instance);
  return kept;
}

/** Limits the session to the tools of the skill, and has the client get an answer after it. */
async function limitToSkill({ scope, call }: Instance): Promise<void> {
  const skill = { id: 'take-orders', name: 'take-orders', tools: [{ name: 'add_order' }] };
  await scope.skillSession?.runWithSession(SESSION_ID, async () => {
    scope.skillSession?.activateSkill(skill.id, skill as never, { skill } as never, { policyMode: 'strict' });
  });
  await call('nour', 'tools/list');
}

function mayCall({ scope }: Instance, toolName: string): Promise<boolean | undefined> | undefined {
  return scope.skillSession?.runWithSession(SESSION_ID, async () => scope.skillSession?.isToolAllowed(toolName));
}

/** What a refused caller can tell apart: all of the answer but the id and time of this one error. */
async function readRefusal(response: Response) {
  const { id, error } = (await response.json()) as {
    id: unknown;
    error: { code: number; message: string; data: Record<string, unknown> };
  };
  const { errorId: _errorId, timestamp: _timestamp, ...data } = error.data;
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    id,
    error: { ...error, data },
  };
}

async function readUntil(stream: Response, marker: string): Promise<string> {
  const reader = (stream.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let received = '';
  while (!received.includes(marker)) {
    const { done, value } = await reader.read();
    if (done) break;
    received += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return received;
}

describe('a persistent session whose instance was built again, with nothing kept but its owner', () => {
  const requests = [
    ['POST', toolsList],
    ['GET', undefined],
    ['DELETE', undefined],
  ] as const;

  async function ownerOnly(): Promise<Kept> {
    const { owner } = await openedSession();
    return { owner };
  }

  it.each(requests)('answers a %s of its owner 404, on which a client opens a new session', async (method, body) => {
    const instance = await startInstance(await ownerOnly());

    const refusal = await readRefusal(await instance.send(method, 'nour', body));

    expect(refusal).toMatchObject({
      status: 404,
      id: body?.id ?? null,
      error: { code: -32600, message: 'Session not found', data: { code: 'SESSION_NOT_FOUND' } },
    });
  });

  it.each(requests)('answers a %s of another caller the same', async (method, body) => {
    const instance = await startInstance(await ownerOnly());

    const toOwner = await readRefusal(await instance.send(method, 'nour', body));
    const toStranger = await readRefusal(await instance.send(method, 'mallory', body));

    expect(toStranger).toEqual(toOwner);
  });

  it('lets its owner initialize it again', async () => {
    const instance = await startInstance(await ownerOnly());

    expect(await initializeAs(instance, 'nour')).toBe(200);
    expect((await instance.call('nour', 'tools/list')).status).toBe(200);
  });
});

describe('a persistent session whose instance was built again, with its state', () => {
  it('goes on with what the client declared in its initialize', async () => {
    const instance = await startInstance(await openedSession());

    const listed = await instance.call('nour', 'tools/list');

    expect(listed.result?.['tools']).toHaveLength(2);
    const { notifications } = instance.scope;
    expect(notifications.getClientInfo(SESSION_ID)).toEqual({ name: 'claude-desktop', version: '1.2.3' });
    expect(notifications.getClientCapabilities(SESSION_ID)).toEqual(initialize.params.capabilities);
    expect(notifications.getPlatformType(SESSION_ID)).toBe('claude');
    expect(instance.mcpServer.getNegotiatedProtocolVersion()).toBe(PROTOCOL);
    expect(instance.mcpServer.getClientCapabilities()).toEqual(initialize.params.capabilities);
  });

  it('sends the updates of its subscriptions on the GET stream its client opens again', async () => {
    const kept = await openedSession(async (instance) => {
      await instance.call('nour', 'resources/subscribe', { uri: 'orders://open' });
    });
    const instance = await startInstance(kept);

    const stream = await instance.send('GET', 'nour');
    expect(stream.status).toBe(200);
    const received = readUntil(stream, 'orders://open');
    await instance.call('nour', 'tools/call', { name: 'add_order', arguments: {} });

    expect(await received).toContain('notifications/resources/updated');
    expect(instance.scope.notifications.getRegisteredServer(SESSION_ID)?.platformEnv).toBe(WORKER_ENV);
  });

  it('keeps no subscription its client ended', async () => {
    const kept = await openedSession(async (instance) => {
      await instance.call('nour', 'resources/subscribe', { uri: 'orders://open' });
      await instance.call('nour', 'resources/unsubscribe', { uri: 'orders://open' });
    });
    const instance = await startInstance(kept);

    await instance.call('nour', 'tools/list');

    expect(instance.scope.notifications.isSubscribed(SESSION_ID, 'orders://open')).toBe(false);
  });

  it('keeps its log level', async () => {
    const kept = await openedSession(async (instance) => {
      await instance.call('nour', 'logging/setLevel', { level: 'warning' });
    });
    const instance = await startInstance(kept);

    await instance.call('nour', 'tools/list');

    expect(instance.scope.notifications.getLogLevel(SESSION_ID)).toBe('warning');
  });

  it('stays limited to the tools of its active skill', async () => {
    const instance = await startInstance(await openedSession(limitToSkill));

    await instance.call('nour', 'tools/list');

    expect(await mayCall(instance, 'add_order')).toBe(true);
    expect(await mayCall(instance, 'cancel_orders')).toBe(false);
  });

  it('is answered 404 when the server has no skills any more that it is limited to', async () => {
    const instance = await startInstance(await openedSession(limitToSkill), CounterWithoutSkillsApp);

    expect((await instance.send('POST', 'nour', toolsList)).status).toBe(404);
  });

  it('is restored once for two requests at the same time', async () => {
    const kept = await openedSession(async (instance) => {
      await instance.call('nour', 'resources/subscribe', { uri: 'orders://open' });
    });
    const { scope, session } = await startInstance(kept);
    const watch = jest.spyOn(scope.resources, 'watchUri');
    const restore = jest.spyOn(scope.notifications, 'setClientInfo');

    const accepted = await Promise.all([
      session?.accepts(new Request('http://localhost/')),
      session?.accepts(new Request('http://localhost/')),
    ]);

    expect(accepted).toEqual([true, true]);
    expect([watch.mock.calls.length, restore.mock.calls.length]).toEqual([1, 1]);
  });

  it('restores nothing for another caller, who gets the answer for an unknown session', async () => {
    const instance = await startInstance(await openedSession());

    const refusal = await readRefusal(await instance.send('POST', 'mallory', toolsList));

    expect(refusal).toMatchObject({ status: 404, id: 2, error: { data: { code: 'SESSION_NOT_FOUND' } } });
    expect(instance.scope.notifications.getClientInfo(SESSION_ID)).toBeUndefined();
    expect((await instance.call('nour', 'tools/list')).status).toBe(200);
  });

  it('starts over when its owner initializes it again', async () => {
    const kept = await openedSession(async (instance) => {
      await instance.call('nour', 'resources/subscribe', { uri: 'orders://open' });
    });
    const instance = await startInstance(kept);

    expect(await initializeAs(instance, 'nour')).toBe(200);

    expect(instance.scope.notifications.isSubscribed(SESSION_ID, 'orders://open')).toBe(false);
    expect(kept.state).not.toContain('orders://open');
  });

  it.each([
    ['cut off', (state: string) => state.slice(0, -5)],
    ['of another version', (state: string) => state.replace('"version":1', '"version":2')],
    ['with a level that does not exist', (state: string) => state.replace('"version":1', '"version":1,"logLevel":"x"')],
  ])('is answered 404 when its state is %s', async (_case, change) => {
    const kept = await openedSession();
    const instance = await startInstance({ ...kept, state: change(kept.state ?? '') });

    expect((await instance.send('POST', 'nour', toolsList)).status).toBe(404);
  });

  it('is answered 404, with nothing of it restored, when it holds more subscriptions than a session may', async () => {
    const kept = await openedSession();
    const resourceUris = Array.from({ length: MAX_RESOURCE_SUBSCRIPTIONS + 1 }, (_, order) => `orders://${order}`);
    const state = JSON.stringify({ ...JSON.parse(kept.state ?? ''), resourceUris });
    const instance = await startInstance({ ...kept, state });

    expect((await instance.send('POST', 'nour', toolsList)).status).toBe(404);
    expect(instance.scope.notifications.getRegisteredServer(SESSION_ID)?.resourceUris).toBeUndefined();
  });
});

describe('the state kept of a persistent session', () => {
  it('holds what the client declared and chose, and no credential', async () => {
    const kept = await openedSession();

    expect(JSON.parse(kept.state ?? '')).toEqual({
      version: 1,
      protocolVersion: PROTOCOL,
      clientCapabilities: initialize.params.capabilities,
      clientInfo: { name: 'claude-desktop', version: '1.2.3' },
      resourceUris: [],
      channelNames: [],
      skillSession: '',
    });
  });

  it('is saved when it changed, and not after every request', async () => {
    const instance = await startInstance({});
    await initializeAs(instance, 'nour');
    await instance.call('nour', 'tools/list');
    expect(instance.saves).toHaveLength(1);

    await instance.call('nour', 'resources/subscribe', { uri: 'orders://open' });

    expect(instance.saves).toHaveLength(2);
    expect(instance.saves[1]).toContain('orders://open');
  });

  it('is saved before the client gets the answer', async () => {
    const kept: Kept = {};
    const instance = await startInstance(kept);
    await initializeAs(instance, 'nour');
    const events: string[] = [];
    kept.storageReady = new Promise((resolve) => setTimeout(resolve, 100)).then(() => void events.push('stored'));

    await instance.call('nour', 'resources/subscribe', { uri: 'orders://open' }).then(() => events.push('answered'));

    expect(events).toEqual(['stored', 'answered']);
  });

  it('is dropped when it cannot be stored, so the session goes on until its instance is gone', async () => {
    const kept: Kept = { maxStateLength: 1000 };
    const instance = await startInstance(kept);
    await initializeAs(instance, 'nour');
    const uri = `orders://${'x'.repeat(1000)}`;

    instance.scope.notifications.subscribeResource(SESSION_ID, uri);
    const listed = await instance.call('nour', 'tools/list');
    const listedAgain = await instance.call('nour', 'tools/list');

    expect([listed.status, listedAgain.status, kept.state]).toEqual([200, 200, '']);
    const restarted = await startInstance(kept);
    expect((await restarted.send('POST', 'nour', toolsList)).status).toBe(404);
  });

  it('is deleted when the owner ends the session', async () => {
    const kept: Kept = {};
    const instance = await startInstance(kept);
    await initializeAs(instance, 'nour');

    const ended = await instance.send('DELETE', 'nour');

    expect(ended.status).toBe(200);
    expect(kept).toEqual({});
    expect((await instance.send('POST', 'nour', toolsList)).status).toBe(404);
    expect((await instance.send('POST', 'nour', initialize)).status).toBe(404);
    expect(kept).toEqual({});
  });
});
