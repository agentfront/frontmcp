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
import {
  MAX_CLIENT_DATA_LENGTH,
  type PersistentSession,
  type PersistentSessionStateStore,
} from '../persistent-session-state';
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
  /** The storage takes and deletes nothing. */
  isFailing?: boolean;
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
      if (kept.isFailing) throw new Error('the storage is down');
      await kept.storageReady;
      saves.push(newState);
      kept.state = newState;
    },
    renew: async () => undefined,
    forget: async () => {
      isGone = true;
      if (kept.isFailing) throw new Error('the storage is down');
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

const rpc = (method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 2, method, params });
const toolsList = rpc('tools/list');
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

/** An `initialize` whose client name, version and capabilities take up this many characters of JSON. */
function initializeWith(length: number) {
  const { clientInfo } = initialize.params;
  const declared = { name: clientInfo.name, version: clientInfo.version };
  const note = 'x'.repeat(length - JSON.stringify([declared, { experimental: { notes: { note: '' } } }, []]).length);
  return { ...initialize, params: { ...initialize.params, capabilities: { experimental: { notes: { note } } } } };
}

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

async function limitToSkill({ call }: Instance): Promise<void> {
  await call('nour', 'skills/load', { skillIds: ['take-orders'], activateSession: true, policyMode: 'strict' });
}

/** The owner's requests get 404, an `initialize` too, and nothing of the session is kept. */
async function expectEnded(instance: Instance, kept: Kept): Promise<void> {
  const end = jest.spyOn(instance.scope.notifications, 'terminateSession');
  expect((await instance.send('POST', 'nour', toolsList)).status).toBe(404);
  expect((await instance.send('POST', 'nour', initialize)).status).toBe(404);
  expect([kept.owner, kept.state]).toEqual([undefined, undefined]);
  expect(end).toHaveBeenCalledTimes(1);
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
    const { call } = await startInstance(await openedSession(limitToSkill));

    const allowed = await call('nour', 'tools/call', { name: 'add_order', arguments: {} });
    const refused = await call('nour', 'tools/call', { name: 'cancel_orders', arguments: {} });

    expect([allowed.result?.isError ?? false, refused.result?.isError]).toEqual([false, true]);
  });

  it('ends when the server has no skills any more that it is limited to', async () => {
    const kept = await openedSession(limitToSkill);
    const instance = await startInstance(kept, CounterWithoutSkillsApp);

    await expectEnded(instance, kept);
  });

  it('is restored once for two requests at the same time', async () => {
    const kept = await openedSession(async (instance) => {
      await instance.call('nour', 'resources/subscribe', { uri: 'orders://open' });
    });
    const { scope, session } = await startInstance(kept);
    const watch = jest.spyOn(scope.resources, 'watchUri');
    const restore = jest.spyOn(scope.notifications, 'setClientInfo');

    const refusals = await Promise.all([
      session?.refusalOf({ method: 'POST', body: toolsList }),
      session?.refusalOf({ method: 'POST', body: toolsList }),
    ]);

    expect(refusals).toEqual([undefined, undefined]);
    expect([watch.mock.calls.length, restore.mock.calls.length]).toEqual([1, 1]);
  });

  it('restores nothing for another caller, who gets the answer for an unknown session', async () => {
    const instance = await startInstance(await openedSession());

    const refusal = await readRefusal(await instance.send('POST', 'mallory', toolsList));

    expect(refusal).toMatchObject({ status: 404, id: 2, error: { data: { code: 'SESSION_NOT_FOUND' } } });
    expect(instance.scope.notifications.getClientInfo(SESSION_ID)).toBeUndefined();
    expect((await instance.call('nour', 'tools/list')).status).toBe(200);
  });

  it('answers an initialize of its owner as before the restart, and goes on as it was', async () => {
    const kept = await openedSession(limitToSkill);
    const instance = await startInstance(kept);

    const again = await instance.send('POST', 'nour', initialize);
    const refused = await instance.call('nour', 'tools/call', { name: 'cancel_orders', arguments: {} });

    expect(again.status).toBe(400);
    expect(await again.text()).toContain('Server already initialized');
    expect(refused.result?.isError).toBe(true);
  });

  it.each([
    ['cut off', (state: string) => state.slice(0, -5)],
    ['of another version', (state: string) => state.replace('"version":1', '"version":2')],
    ['with a level that does not exist', (state: string) => state.replace('"version":1', '"version":1,"logLevel":"x"')],
  ])('ends when its state is %s', async (_case, change) => {
    const kept = await openedSession();
    kept.state = change(kept.state ?? '');

    await expectEnded(await startInstance(kept), kept);
  });

  it('ends, with nothing of it restored, when it holds more subscriptions than a session may', async () => {
    const kept = await openedSession();
    const resourceUris = Array.from({ length: MAX_RESOURCE_SUBSCRIPTIONS + 1 }, (_, order) => `orders://${order}`);
    kept.state = JSON.stringify({ ...JSON.parse(kept.state ?? ''), resourceUris });
    const instance = await startInstance(kept);
    const watch = jest.spyOn(instance.scope.resources, 'watchUri');

    await expectEnded(instance, kept);
    expect(watch).not.toHaveBeenCalled();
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

  it('takes up to 64000 characters of what the client declares, and gives them back after a restart', async () => {
    const kept: Kept = {};
    const refusing = await startInstance(kept);
    const refusal = await readRefusal(await refusing.send('POST', 'nour', initializeWith(MAX_CLIENT_DATA_LENGTH + 1)));
    expect(refusal).toMatchObject({ status: 400, id: 1, error: { data: { code: 'SESSION_DATA_TOO_LARGE' } } });
    expect(refusal.error.message).toContain('64000 characters');
    expect(kept.state).toBeUndefined();

    const instance = await startInstance({});
    const opened = await instance.send('POST', 'nour', initializeWith(MAX_CLIENT_DATA_LENGTH));
    expect(await opened.text()).toContain('"result"');
    const restarted = await startInstance({ ...kept, state: instance.saves[0] });

    expect(opened.status).toBe(200);
    expect((await restarted.call('nour', 'tools/list')).status).toBe(200);
  });

  it('refuses a subscription past that length, and keeps the ones before it', async () => {
    const kept: Kept = {};
    const instance = await startInstance(kept);
    await (await instance.send('POST', 'nour', initializeWith(MAX_CLIENT_DATA_LENGTH - 200))).text();
    await instance.call('nour', 'resources/subscribe', { uri: 'orders://open' });
    const uri = `orders://${'x'.repeat(200)}`;

    const refused = await instance.send('POST', 'nour', rpc('resources/subscribe', { uri }));
    expect(await readRefusal(refused)).toMatchObject({
      status: 400,
      error: { data: { code: 'SESSION_DATA_TOO_LARGE' } },
    });

    const restarted = await startInstance(kept);
    await restarted.call('nour', 'tools/list');
    const { notifications } = restarted.scope;
    expect(notifications.isSubscribed(SESSION_ID, 'orders://open')).toBe(true);
    expect(notifications.isSubscribed(SESSION_ID, uri)).toBe(false);
  });

  it('is what an initialize is answered with an error for, when it cannot be stored', async () => {
    const instance = await startInstance({ maxStateLength: 0 });

    const opened = await instance.call('nour', 'initialize', initialize.params);

    expect(opened.result).toBeUndefined();
    expect(opened.error?.message).toBe('The session could not be stored. Try again.');
  });

  it('stays as the client was told when the storage takes nothing any more', async () => {
    const kept = await openedSession();
    const { state } = kept;
    const instance = await startInstance(kept);
    await instance.call('nour', 'tools/list');
    kept.isFailing = true;

    const subscribed = await instance.call('nour', 'resources/subscribe', { uri: 'orders://open' });

    expect(subscribed.error?.message).toBe('The session could not be stored. Try again.');
    expect(kept.state).toBe(state);
  });

  it.each([
    ['than the storage takes', 1000, 1000],
    ['than a session keeps', undefined, MAX_CLIENT_DATA_LENGTH],
  ])(
    'is dropped when it is longer %s, so the session ends with its instance',
    async (_what, maxStateLength, length) => {
      const kept: Kept = { maxStateLength };
      const instance = await startInstance(kept);
      await initializeAs(instance, 'nour');
      const uri = `orders://${'x'.repeat(length)}`;

      instance.scope.notifications.subscribeResource(SESSION_ID, uri);
      const listed = await instance.call('nour', 'tools/list');
      const listedAgain = await instance.call('nour', 'tools/list');

      expect([listed.status, listedAgain.status, kept.state]).toEqual([200, 200, '']);
      const restarted = await startInstance(kept);
      expect((await restarted.send('POST', 'nour', toolsList)).status).toBe(404);
    },
  );

  it('is deleted by a DELETE that is sent again after the storage failed', async () => {
    const kept: Kept = {};
    const instance = await startInstance(kept);
    await initializeAs(instance, 'nour');
    const end = jest.spyOn(instance.scope.notifications, 'terminateSession');
    kept.isFailing = true;

    const refusal = await readRefusal(await instance.send('DELETE', 'nour'));
    const statuses = [
      (await instance.send('POST', 'nour', toolsList)).status,
      (await instance.send('DELETE', 'mallory')).status,
      (await instance.send('DELETE', 'nour')).status,
    ];
    kept.isFailing = false;
    statuses.push((await instance.send('DELETE', 'nour')).status, (await instance.send('DELETE', 'nour')).status);

    expect(refusal).toMatchObject({ status: 503, error: { data: { code: 'SESSION_STORAGE_UNAVAILABLE' } } });
    expect(refusal.error.message).toBe('The session ended, but was not deleted. Send the DELETE again.');
    expect(statuses).toEqual([404, 404, 503, 200, 404]);
    expect([kept.state, kept.owner]).toEqual([undefined, undefined]);
    expect(end).toHaveBeenCalledTimes(1);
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
