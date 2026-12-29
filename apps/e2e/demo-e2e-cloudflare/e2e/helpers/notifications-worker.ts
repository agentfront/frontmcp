import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

import { mkdtemp, rm } from '@frontmcp/utils';

import { pause, type Isolate, type RpcAnswer } from './runs-worker';

const PROTOCOL_20260728 = '2026-07-28';
const SESSION_SECRET = 'cf-notifications-e2e-secret-0123456789';

export interface Told {
  method: string;
  params: Record<string, unknown>;
}

/** The bundled fixture in workerd as two isolates, whose stores and objects a restart opens again. */
export class NotificationsWorker {
  private constructor(
    private miniflare: Miniflare,
    private readonly open: () => Promise<Miniflare>,
    private readonly stateDir: string,
    readonly log: string[],
  ) {}

  static async start(bundleDir: string, compatibilityDate = '2024-11-11'): Promise<NotificationsWorker> {
    const stateDir = await mkdtemp(join(tmpdir(), 'frontmcp-notifications-state-'));
    const log: string[] = [];
    const isolate = (name: Isolate, scriptName?: Isolate) => ({
      name,
      modulesRoot: bundleDir,
      modules: [{ type: 'ESModule' as const, path: join(bundleDir, 'worker.js') }],
      compatibilityDate,
      compatibilityFlags: ['nodejs_compat'],
      durableObjects: {
        FRONTMCP_STORE: { className: 'FrontMcpStore', scriptName, useSQLite: true },
        FRONTMCP_RUNS: { className: 'FrontMcpRun', scriptName, useSQLite: true },
        FRONTMCP_SESSIONS: { className: 'FrontMcpSession', scriptName, useSQLite: true },
        FRONTMCP_HUB: { className: 'FrontMcpHub', scriptName, useSQLite: true },
      },
      bindings: { MCP_SESSION_SECRET: SESSION_SECRET },
    });
    const open = async () => {
      const miniflare = new Miniflare({
        ...convertV4MiniflareOptions({
          workers: [isolate('isolate-1'), isolate('isolate-2', 'isolate-1')],
          handleStructuredLogs: ({ message }) => log.push(`${message}\n`),
        }),
        resourcePersistencePath: stateDir,
      });
      await miniflare.ready;
      return miniflare;
    };
    return new NotificationsWorker(await open(), open, stateDir, log);
  }

  /** Stop both isolates and the objects, whatever they run, and start them again on the same stores. */
  async restart(): Promise<void> {
    await this.miniflare.dispose();
    this.miniflare = await this.open();
  }

  /** Call the Worker as its Cron Trigger does; answers how the platform counts the call. */
  async tick(isolate: Isolate): Promise<string> {
    const worker = await this.miniflare.getWorker(isolate);
    return (await worker.scheduled({ cron: '* * * * *' })).outcome;
  }

  async fetch(isolate: Isolate, init: { method: string; headers: Record<string, string>; body?: string }) {
    return (await this.miniflare.getWorker(isolate)).fetch('http://localhost/mcp', init);
  }

  async dispose(): Promise<void> {
    await this.miniflare.dispose();
    await rm(this.stateDir, { recursive: true, force: true });
  }
}

/** What a client was told on the streams it opened. */
class Listener {
  readonly told: Told[] = [];
  protected reader?: ReadableStreamDefaultReader<Uint8Array>;

  constructor(protected readonly worker: NotificationsWorker) {}

  /** Resolves once the client was told `count` messages. */
  untilTold = (count: number) => this.until((told) => told.length >= count);

  /** Resolves once what the client was told is as `isDone` wants it. */
  async until(isDone: (told: Told[]) => boolean, withinMs = 30_000): Promise<Told[]> {
    const deadline = Date.now() + withinMs;
    while (!isDone(this.told)) {
      if (Date.now() > deadline) {
        throw new Error(`Told only ${JSON.stringify(this.told)}:\n${this.worker.log.join('').slice(-4000)}`);
      }
      await pause(100);
    }
    return this.told;
  }

  protected follow(response: { ok: boolean; status: number; body: unknown }): void {
    if (!response.ok || !response.body) throw new Error(`The stream was answered with HTTP ${response.status}`);
    this.reader = (response.body as ReadableStream<Uint8Array>).getReader();
    void this.readAll(this.reader).catch(() => undefined);
  }

  private async readAll(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const lines = (text + decoder.decode(value, { stream: true })).split('\n');
      text = lines.pop() ?? '';
      const messages = lines.filter((line) => line.startsWith('data: {'));
      this.told.push(...messages.map((line) => JSON.parse(line.slice('data: '.length)) as Told));
    }
  }
}

/** A client on protocol 2026-07-28, which has no session. */
export class SessionlessClient extends Listener {
  constructor(
    worker: NotificationsWorker,
    private readonly token = 'desk-key',
  ) {
    super(worker);
  }

  /** Opens an `events/stream` for the orders; answers the error of a refused one. */
  async streamOrders(isolate: Isolate, cursor?: string): Promise<{ code: number; message: string } | undefined> {
    const response = await this.send(isolate, 'events/stream', { name: 'order.placed', ...(cursor && { cursor }) });
    if (!response.headers.get('content-type')?.includes('text/event-stream')) {
      return ((await response.json()) as RpcAnswer).error;
    }
    this.follow(response);
    return undefined;
  }

  /** The client goes, without a word to the server. */
  async leave(): Promise<void> {
    await this.reader?.cancel();
  }

  /** The orders it was told of. */
  orders = () =>
    this.told
      .filter(({ method }) => method === 'notifications/events/event')
      .map(({ params }) => (params['data'] as { orderId: string }).orderId);

  /** Opens a `subscriptions/listen` stream for a resource. */
  async listen(isolate: Isolate, uri = 'desk://board'): Promise<void> {
    const notifications = { resourceSubscriptions: [uri] };
    this.follow(await this.send(isolate, 'subscriptions/listen', { notifications }));
  }

  async callTool(isolate: Isolate, name: string, args: Record<string, unknown> = {}): Promise<string> {
    return (await this.send(isolate, 'tools/call', { name, arguments: args })).text();
  }

  private send(isolate: Isolate, method: string, params: Record<string, unknown>) {
    const _meta = {
      'io.modelcontextprotocol/protocolVersion': PROTOCOL_20260728,
      'io.modelcontextprotocol/clientInfo': { name: 'notifications-e2e', version: '1.0.0' },
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    return this.worker.fetch(isolate, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${this.token}`,
        'mcp-protocol-version': PROTOCOL_20260728,
        'mcp-method': method,
        ...(typeof params['name'] === 'string' && { 'mcp-name': params['name'] }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'r-1', method, params: { ...params, _meta } }),
    });
  }
}

/** The client of one session. */
export class SessionClient extends Listener {
  private sessionId = '';

  private constructor(
    worker: NotificationsWorker,
    private readonly token: string,
  ) {
    super(worker);
  }

  static async open(worker: NotificationsWorker, token = 'desk-key'): Promise<SessionClient> {
    const client = new SessionClient(worker, token);
    const clientInfo = { name: 'notifications-e2e', version: '1.0.0' };
    await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo });
    await client.send('POST', 'isolate-1', { jsonrpc: '2.0', method: 'notifications/initialized' });
    await client.request('logging/setLevel', { level: 'info' });
    return client;
  }

  /** Open the stream of the session, which stays open until the Worker stops. */
  async listen(isolate: Isolate = 'isolate-1'): Promise<void> {
    this.follow(await this.send('GET', isolate));
  }

  async request(method: string, params: Record<string, unknown>): Promise<RpcAnswer> {
    const response = await this.send('POST', 'isolate-1', { jsonrpc: '2.0', id: 1, method, params });
    this.sessionId ||= response.headers.get('mcp-session-id') ?? '';
    const body = await response.text();
    const data = body.split('\n').find((line) => line.startsWith('data: {'));
    return JSON.parse(data ? data.slice('data: '.length) : body) as RpcAnswer;
  }

  async startTask(name: string, args: Record<string, unknown>): Promise<string> {
    const params = { name, arguments: args, task: { ttl: 60_000 }, _meta: { progressToken: 'p-1' } };
    const answer = await this.request('tools/call', params);
    const task = answer.result?.['task'] as { taskId: string } | undefined;
    if (!task) throw new Error(`${name} started no task: ${JSON.stringify(answer)}\n${this.worker.log.join('')}`);
    return task.taskId;
  }

  private send(method: 'GET' | 'POST', isolate: Isolate, body?: unknown) {
    return this.worker.fetch(isolate, {
      method,
      headers: {
        'content-type': 'application/json',
        accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
        authorization: `Bearer ${this.token}`,
        'mcp-protocol-version': '2025-11-25',
        ...(this.sessionId && { 'mcp-session-id': this.sessionId }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }
}
