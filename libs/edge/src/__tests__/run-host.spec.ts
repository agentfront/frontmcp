/**
 * Background tasks of a Worker, end to end: `createEdgeMcp({ runs })`, the Durable Object class of the runs and the
 * real SDK. Each object builds a server of its own; its alarm starts the run, and may come again after a kill.
 */
import 'reflect-metadata';

import {
  App,
  FrontMcpInstance,
  Job,
  JobContext,
  LogLevel,
  Tool,
  ToolContext,
  Workflow,
  type Scope,
} from '@frontmcp/sdk';

import { createEdgeMcp, StorageDurableObject, type EdgeMcp } from '../index';
import { createEdgeRunHost } from '../run-host';

const TASKS = { extensions: { 'io.modelcontextprotocol/tasks': {} } };
const META = 'io.modelcontextprotocol/';

let runsOfTheTool = 0;
let work: (signal?: AbortSignal) => Promise<string> = async () => 'done';

@Tool({ name: 'export', inputSchema: {}, execution: { taskSupport: 'required' } })
class ExportTool extends ToolContext {
  async execute() {
    runsOfTheTool++;
    return { answer: await work(this.signal) };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ExportTool] })
class DeskApp {}

/** The storage of one Durable Object, with its alarm. */
class FakeStorage {
  readonly values = new Map<string, unknown>();
  /** What was on disk at each `sync()`. */
  readonly synced: string[] = [];
  alarmAt: number | undefined;

  async get(key: string) {
    return structuredClone(this.values.get(key));
  }
  async put(key: string, value: unknown) {
    this.values.set(key, structuredClone(value));
  }
  async delete(key: string) {
    return this.values.delete(key);
  }
  async list() {
    return new Map(this.values);
  }
  async deleteAll() {
    this.values.clear();
  }
  async setAlarm(scheduledTime: number) {
    this.alarmAt = scheduledTime;
  }
  async sync() {
    this.synced.push(JSON.stringify([...this.values.values()]));
  }
}

interface DurableObjectLike {
  fetch(request: Request): Promise<Response>;
  alarm(invocation?: { retryCount: number }): Promise<void>;
}

/** A Durable Object namespace: its objects keep their storage when their instance is dropped. */
class FakeNamespace {
  readonly storages = new Map<string, FakeStorage>();
  readonly instances = new Map<string, DurableObjectLike>();
  /** Makes the next call reach the object, and loses its answer. */
  losesNextAnswer = false;
  requests: Request[] = [];

  constructor(private readonly create: (state: unknown) => DurableObjectLike) {}

  idFromName(name: string) {
    return { name, equals: (other: { name: string }) => other.name === name };
  }

  get({ name }: { name: string }) {
    return {
      fetch: async (request: Request) => {
        this.requests.push(request.clone());
        const answer = await this.instance(name).fetch(request);
        if (!this.losesNextAnswer) return answer;
        this.losesNextAnswer = false;
        throw new Error('Network connection lost');
      },
    };
  }

  instance(name: string): DurableObjectLike {
    const storage = this.storages.get(name) ?? new FakeStorage();
    this.storages.set(name, storage);
    const instance = this.instances.get(name) ?? this.create({ id: this.idFromName(name), storage });
    this.instances.set(name, instance);
    return instance;
  }

  only(): { name: string; storage: FakeStorage } {
    const [[name, storage]] = this.storages;
    return { name, storage };
  }

  /** Runs the alarm of each object. */
  async ringAll(): Promise<void> {
    for (const name of [...this.storages.keys()]) await this.instance(name).alarm();
  }

  /** Runs the alarm of the only object that has one. */
  async ring(retryCount = 0): Promise<void> {
    const { name, storage } = this.only();
    storage.alarmAt = undefined;
    await this.instance(name).alarm({ retryCount });
  }
}

let mcp: EdgeMcp;
let env: Record<string, unknown>;
let runs: FakeNamespace;

const platformConfig = (options: Record<string, unknown> = {}) => ({
  info: { name: 'edge-runs', version: '1.0.0' },
  apps: [DeskApp],
  auth: { mode: 'static', tokens: ['alice-key', 'bob-key'] },
  logging: { level: LogLevel.Off },
  tasks: { storage: { type: 'cloudflare-durable-object' } },
  ...options,
});

function startPlatform(options: Record<string, unknown> = {}, bindings: Record<string, unknown> = {}): void {
  mcp = createEdgeMcp({ ...platformConfig(options), runs: {}, ...options } as never);
  const stores = new FakeNamespace((state) => new StorageDurableObject(state) as DurableObjectLike);
  runs = new FakeNamespace((state) => new mcp.RunDurableObject(state, env));
  env = { FRONTMCP_STORE: stores, FRONTMCP_RUNS: runs, ...bindings };
}

async function rpc(method: string, params: Record<string, unknown>, token = 'alice-key') {
  const response = await mcp.fetch(
    new Request('https://worker.example/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(typeof (params['name'] ?? params['taskId']) === 'string' && {
          'mcp-name': String(params['name'] ?? params['taskId']),
        }),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            [`${META}protocolVersion`]: '2026-07-28',
            [`${META}clientInfo`]: { name: 'spec', version: '1' },
            [`${META}clientCapabilities`]: TASKS,
          },
        },
      }),
    }),
    env,
  );
  const text = await response.text();
  const data = text.startsWith('{') ? text : (text.match(/^data: (.*)$/m)?.[1] ?? '{}');
  return { status: response.status, ...(JSON.parse(data) as { result?: Record<string, unknown>; error?: unknown }) };
}

async function startTask(): Promise<string> {
  const { result } = await rpc('tools/call', { name: 'export', arguments: {} });
  return (result as { taskId: string }).taskId;
}
const taskOf = async (taskId: string) => (await rpc('tasks/get', { taskId })).result;

const secretBefore = process.env['MCP_SESSION_SECRET'];

beforeEach(() => {
  process.env['MCP_SESSION_SECRET'] = 'run-host-spec-secret-0123456789-012345';
  runsOfTheTool = 0;
  work = async () => 'done';
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
  else process.env['MCP_SESSION_SECRET'] = secretBefore;
});

describe('a background task of an app that has a scope of its own', () => {
  @App({ id: 'archive', name: 'Archive', tools: [ExportTool], standalone: true })
  class StandaloneApp {}

  @App({ id: 'billing', name: 'Billing', tools: [ExportTool] })
  class SplitApp {}

  it.each([
    ['a standalone app', { apps: [DeskApp, StandaloneApp] }, 'archive'],
    ['an app of a server with splitByApp', { apps: [DeskApp, SplitApp], splitByApp: true }, 'billing'],
  ])('runs in the object: %s', async (_, options, appId) => {
    startPlatform(options);
    await rpc('tools/list', {});
    const config = { ...platformConfig(options), serve: false } as Parameters<
      typeof FrontMcpInstance.createForGraph
    >[0];
    const server = await FrontMcpInstance.createForGraph(config, {
      backgroundRuns: createEdgeRunHost('FRONTMCP_RUNS'),
    });
    const scope = (server.getScopes() as Scope[]).find(({ id }) => id === appId) as Scope;
    await scope.runFlowForOutput('tools:call-tool', {
      request: { method: 'tools/call', params: { name: 'export', arguments: {}, task: {} } },
      ctx: { authInfo: { sessionId: 'desk-session', token: '', clientId: 'desk', scopes: [] } },
    } as never);
    expect(runsOfTheTool).toBe(0);

    await runs.ring();

    expect(runsOfTheTool).toBe(1);
    await server.shutdown();
  });
});

describe('a scheduled workflow of a Worker with two apps', () => {
  const ran: string[] = [];

  const appWithDigest = (id: string, options: { standalone?: true } = {}) => {
    @Job({ name: 'send-digest', inputSchema: {}, outputSchema: {} })
    class SendDigestJob extends JobContext {
      async execute() {
        ran.push(id);
        return {};
      }
    }

    @Workflow({
      name: 'digest',
      trigger: 'schedule',
      schedule: { cron: '* * * * *', timezone: 'UTC' },
      steps: [{ id: 'send', jobName: 'send-digest' }],
    })
    class DigestWorkflow {}

    @App({ id, name: id, jobs: [SendDigestJob], workflows: [DigestWorkflow], ...options })
    class DigestApp {}
    return DigestApp;
  };

  it.each([
    ['a standalone app', { apps: [appWithDigest('desk'), appWithDigest('archive', { standalone: true })] }],
    ['splitByApp', { apps: [appWithDigest('desk'), appWithDigest('archive')], splitByApp: true }],
  ])('runs for each of them at one call of the clock: %s', async (_, options) => {
    const store = { type: 'cloudflare-durable-object' };
    startPlatform({ ...options, tasks: undefined, jobs: { enabled: true, store }, clock: { store } });
    ran.length = 0;
    const noon = Date.parse('2027-03-01T12:00:05Z');
    const now = jest.spyOn(Date, 'now').mockReturnValue(noon);
    await mcp.scheduled?.({ cron: '* * * * *' }, env);
    expect(ran).toEqual([]);

    now.mockReturnValue(noon + 60_000);
    await mcp.scheduled?.({ cron: '* * * * *' }, env);
    await runs.ringAll();

    expect([...ran].sort()).toEqual(['archive', 'desk']);
  });
});

describe('a background task of a Worker', () => {
  beforeEach(() => startPlatform());

  it('runs in the alarm of an object of its own, which keeps nothing afterwards', async () => {
    const taskId = await startTask();
    const { name, storage } = runs.only();
    expect(JSON.parse(name)).toEqual(['edge-runs', expect.any(String), 'task', taskId]);
    expect(storage.alarmAt).toBeLessThanOrEqual(Date.now());
    expect(runsOfTheTool).toBe(0);

    await runs.ring();

    expect(runsOfTheTool).toBe(1);
    expect(await taskOf(taskId)).toMatchObject({ status: 'completed' });
    expect(storage.values.size).toBe(0);
  });

  it('keeps its caller sealed until the start, and has deleted it before the tool runs', async () => {
    let keptWhileRunning = '';
    await startTask();
    const { storage } = runs.only();
    const waiting = JSON.stringify([...storage.values.values()]);
    expect(waiting).toContain('sealedCaller');
    expect(waiting).not.toContain('alice-key');
    work = async () => {
      keptWhileRunning = storage.synced.join();
      return 'done';
    };

    await runs.ring();

    expect(keptWhileRunning).toContain('"phase":"started"');
    expect(keptWhileRunning).not.toContain('sealedCaller');
  });

  it('fails without a second run when the alarm comes again after a kill', async () => {
    let begin: () => void = () => undefined;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    work = () => new Promise(() => begin());
    const taskId = await startTask();
    void runs.ring();
    await begun;
    runs.instances.clear();

    await runs.ring();

    expect(runsOfTheTool).toBe(1);
    expect(await taskOf(taskId)).toMatchObject({
      status: 'failed',
      statusMessage: expect.stringContaining('The platform ended the run'),
    });
    expect(runs.only().storage.values.size).toBe(0);
    await runs.ring();
    expect(runsOfTheTool).toBe(1);
  });

  it('is stopped by a cancel, which reaches its object', async () => {
    let begin: () => void = () => undefined;
    const begun = new Promise<void>((resolve) => (begin = resolve));
    work = (signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('stopped')));
        begin();
      });
    const taskId = await startTask();
    const running = runs.ring();
    await begun;

    await rpc('tasks/cancel', { taskId });
    await running;

    expect(await taskOf(taskId)).toMatchObject({ status: 'cancelled' });
  });

  it('starts once when the answer of its object was lost', async () => {
    runs.losesNextAnswer = true;
    const taskId = await startTask();
    expect(runs.requests).toHaveLength(2);

    await runs.ring();

    expect(runsOfTheTool).toBe(1);
    expect(await taskOf(taskId)).toMatchObject({ status: 'completed' });
  });

  it.each([
    ['refuses it', async () => new Response(null, { status: 500 })],
    ['cannot be reached', async () => Promise.reject(new Error('Network connection lost'))],
  ])('is told to its caller as not started when its object %s', async (_, fetch) => {
    jest.spyOn(runs, 'get').mockReturnValue({ fetch });

    const answer = await rpc('tools/call', { name: 'export', arguments: {} });

    expect(answer.result).toMatchObject({ isError: true, _meta: { code: 'BACKGROUND_RUN_NOT_STARTED' } });
    expect(JSON.stringify(answer)).not.toMatch(/Durable Object|Network/);
  });
});

describe('the Durable Object of a background run', () => {
  beforeEach(() => startPlatform());

  const send = (name: string, path: string, body: string) =>
    runs.instance(name).fetch(new Request(`https://frontmcp-run${path}`, { method: 'POST', body }));

  it('takes only what the Worker sealed for it, and no hand-over older than the one it has', async () => {
    await startTask();
    const { name, storage } = runs.only();
    const body = await runs.requests[0].text();
    const run = JSON.parse(body) as Record<string, unknown>;

    expect((await send('another object', '/start', body)).status).toBe(403);
    expect((await send(name, '/start', JSON.stringify({ ...run, handOver: 2 }))).status).toBe(403);
    expect((await send(name, '/start', body)).status).toBe(204);
    storage.values.set('frontmcp:run', { phase: 'waiting', run: { ...run, handOver: 2 } });
    expect((await send(name, '/start', body)).status).toBe(409);
    expect((await send(name, '/other', body)).status).toBe(404);
    expect((await send(name, '/look-again', body)).status).toBe(204);
  });

  it('keeps a hand-over that came while the one before it was ending', async () => {
    const taskId = await startTask();
    const { storage } = runs.only();
    const next = { phase: 'waiting', run: { runId: taskId, handOver: 2 } };
    work = async () => {
      storage.values.set('frontmcp:run', next);
      return 'done';
    };

    await runs.ring();

    expect(storage.values.get('frontmcp:run')).toEqual(next);
  });

  it('lets the platform send the alarm again while its server does not start', async () => {
    const taskId = await startTask();
    const store = env['FRONTMCP_STORE'];
    delete env['FRONTMCP_STORE'];
    await expect(runs.ring()).rejects.toThrow();
    env['FRONTMCP_STORE'] = store;

    await runs.ring();

    expect(runsOfTheTool).toBe(0);
    expect(await taskOf(taskId)).toMatchObject({ status: 'failed', statusMessage: 'The task did not start.' });
  });
});

describe('an alarm the platform gives up on', () => {
  beforeEach(() => startPlatform());

  it('leaves nothing in the object after its last retry, and until then what a retry needs', async () => {
    await startTask();
    const { storage } = runs.only();
    delete env['FRONTMCP_STORE'];
    for (let retryCount = 0; retryCount < 6; retryCount++) {
      await expect(runs.ring(retryCount)).rejects.toThrow();
      expect(storage.values.size).toBe(1);
    }

    await expect(runs.ring(6)).rejects.toThrow();

    expect(storage.values.size).toBe(0);
    expect(runsOfTheTool).toBe(0);
  });

  it('leaves a hand-over that came meanwhile', async () => {
    const taskId = await startTask();
    const { storage } = runs.only();
    const next = { phase: 'waiting', run: { runId: taskId, handOver: 2 } };
    work = async () => {
      storage.values.set('frontmcp:run', next);
      return 'done';
    };
    jest
      .spyOn(storage, 'get')
      .mockImplementationOnce(FakeStorage.prototype.get)
      .mockRejectedValueOnce(new Error('disk'));

    await expect(runs.ring(6)).rejects.toThrow('disk');

    expect(storage.values.get('frontmcp:run')).toEqual(next);
  });
});

describe('a Worker with `runs`', () => {
  it.each([
    ['has no binding', undefined],
    ['has another binding under the name', { get: async () => null }],
  ])('does not start when it %s', async (_, binding) => {
    startPlatform({}, { FRONTMCP_RUNS: binding });

    const answer = await rpc('tools/list', {});

    expect(answer).toMatchObject({ status: 500, error: 'server_misconfigured', code: 'BACKGROUND_RUNS_UNAVAILABLE' });
  });

  it('takes another name for the binding', async () => {
    startPlatform({ runs: { binding: 'DESK_RUNS' } }, { FRONTMCP_RUNS: undefined });
    env['DESK_RUNS'] = runs;
    const taskId = await startTask();

    await runs.ring();

    expect(await taskOf(taskId)).toMatchObject({ status: 'completed' });
  });
});
