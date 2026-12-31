/** `subscriptions/listen` with `taskIds`: a caller hears of its own tasks as `notifications/tasks`, whole and at once. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import type { Scope } from '../../../scope/scope.instance';
import type { TaskStore } from '../../../task/store/task.store';
import { McpStatelessClient, TASKS_CLIENT_CAPABILITY } from '../client/mcp-stateless.client';
import { MAX_LISTEN_STREAMS } from '../listen-streams';

@Tool({ name: 'export_rows', inputSchema: {}, execution: { taskSupport: 'required' } })
class ExportRowsTool extends ToolContext {
  async execute() {
    const { content } = await this.elicit('Which rows?', z.object({ rows: z.number() }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { exported: content?.rows };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ExportRowsTool] })
class DeskApp {}

const CAPABILITIES = { ...TASKS_CLIENT_CAPABILITY, elicitation: { form: {} } };

describe('subscriptions/listen with taskIds', () => {
  let server: TestFetchServer;
  let config: FrontMcpConfigInput;
  let clientOf: (user: string) => McpStatelessClient;
  const sent: string[] = [];

  beforeAll(async () => {
    const { issuer, jwks, sign } = await createTestJwtIssuer('http://127.0.0.1:5557');
    config = {
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      elicitation: { enabled: true },
      tasks: { enabled: true, defaultPollIntervalMs: 500 },
      auth: { mode: 'transparent', provider: issuer, providerConfig: { jwks }, expectedAudience: 'desk' },
    } as unknown as FrontMcpConfigInput;
    server = await createTestFetchServer(config);
    const tokens = new Map(
      await Promise.all(['ada', 'omar'].map(async (u) => [u, await sign({ aud: 'desk' }, u)] as const)),
    );
    clientOf = (user) =>
      new McpStatelessClient({
        url: 'http://localhost/',
        headers: { authorization: `Bearer ${tokens.get(user)}` },
        capabilities: CAPABILITIES,
        handlers: { onElicit: () => ({ action: 'accept', content: { rows: 7 } }) },
        fetchImpl: (async (url: string, init?: RequestInit) => {
          sent.push((JSON.parse(String(init?.body)) as { method: string }).method);
          return server.handler(new Request(url, init));
        }) as typeof fetch,
      });
  });

  afterAll(() => disposeServers([server]));

  const startExport = async (user: string) => {
    const started = await clientOf(user).startTool('export_rows');
    if (started.kind !== 'task') throw new Error('No task');
    return started.task;
  };

  it('grants the tasks of the caller alone, and tells each state of one until its end', async () => {
    const [mine, theirs] = await Promise.all([startExport('ada'), startExport('omar')]);
    const told: Array<Record<string, any>> = [];
    const asked = [mine.reference.taskId, theirs.reference.taskId, 'no-such-task'];

    const { acknowledged, close } = await clientOf('ada').listen({ taskIds: asked }, ({ method, params }) => {
      if (method === 'notifications/tasks' && params) told.push(params);
    });
    expect(acknowledged).toEqual({ taskIds: [mine.reference.taskId] });

    await mine.wait();
    await new Promise((resolve) => setTimeout(resolve, 700));
    close();

    expect(new Set(told.map(({ taskId }) => taskId))).toEqual(new Set([mine.reference.taskId]));
    expect(told.map(({ status }) => status)).toContain('input_required');
    expect(told.filter(({ status }) => status === 'completed')).toEqual([
      expect.objectContaining({
        ttlMs: expect.any(Number),
        result: expect.objectContaining({ structuredContent: { exported: 7 } }),
      }),
    ]);
    await theirs.cancel();
  }, 30_000);

  it('gives a client that listens the result with fewer polls than one that does not', async () => {
    const polls = async (listen: boolean) => {
      sent.length = 0;
      expect(await clientOf('ada').callTool('export_rows', {}, { listen })).toMatchObject({
        structuredContent: { exported: 7 },
      });
      return sent.filter((method) => method === 'tasks/get').length;
    };

    expect(await polls(true)).toBeLessThanOrEqual(1);
    expect(await polls(false)).toBeGreaterThan(1);
  }, 30_000);

  it('tells of a task that ended before the stream was opened', async () => {
    const task = await startExport('ada');
    await task.wait();

    const state = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
      clientOf('ada')
        .listen({ taskIds: [task.reference.taskId] }, ({ params }) => resolve(params))
        .catch(reject);
    });
    expect(state).toMatchObject({ taskId: task.reference.taskId, status: 'completed' });
  }, 30_000);

  it('reads no task for a caller who holds as many streams as it may', async () => {
    const task = await startExport('omar');
    const store = (server.instance.getScopes()[0] as Scope).taskStore as TaskStore;
    const client = clientOf('omar');
    const watched = { taskIds: [task.reference.taskId] };
    const listen = (notifications: Record<string, unknown>) => client.listen(notifications, () => undefined);
    const open = await Promise.all(
      Array.from({ length: MAX_LISTEN_STREAMS - 1 }, () => listen({ toolsListChanged: true })),
    );
    const get = jest.spyOn(store, 'get');
    try {
      // A stream that fails to open is not counted, so one more fits
      get.mockRejectedValueOnce(new Error('store away'));
      await expect(listen(watched)).rejects.not.toThrow('429');
      open.push(await listen({ toolsListChanged: true }));

      get.mockClear();
      await expect(listen(watched)).rejects.toThrow('429');
      expect(get).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
      for (const stream of open) stream.close();
    }
    await task.cancel();
  }, 60_000);

  it('makes room at once for a client that went away while its tasks were looked up', async () => {
    const task = await startExport('omar');
    const store = (server.instance.getScopes()[0] as Scope).taskStore as TaskStore;
    const client = clientOf('omar');
    const listen = (options = {}) => client.listen({ toolsListChanged: true }, () => undefined, options);
    const open = await Promise.all(Array.from({ length: MAX_LISTEN_STREAMS - 1 }, () => listen()));
    const caller = new AbortController();
    let answer: () => void = () => undefined;
    const isAsked = new Promise<void>((asked) => {
      jest.spyOn(store, 'get').mockImplementationOnce(() => {
        asked();
        return new Promise((resolve) => (answer = () => resolve(null)));
      });
    });
    try {
      const gone = client.listen({ taskIds: [task.reference.taskId] }, () => undefined, { signal: caller.signal });
      gone.catch(() => undefined);
      await isAsked;
      await expect(listen()).rejects.toThrow('429');

      caller.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));

      open.push(await listen());
    } finally {
      answer();
      jest.restoreAllMocks();
      for (const stream of open) stream.close();
    }
    await task.cancel();
  }, 60_000);

  it('says of a server without background tasks that it has none', async () => {
    const without = await createTestFetchServer({ ...config, auth: { mode: 'public' }, tasks: { enabled: false } });
    try {
      const options = { capabilities: CAPABILITIES };
      const call = await rpc20260728(without.handler, 'tools/call', { name: 'export_rows', arguments: {} }, options);
      expect(call.message.error).toMatchObject({
        code: -32602,
        message: 'Tool "export_rows" runs as a background task, and this server runs none',
      });
      const get = await rpc20260728(without.handler, 'tasks/get', { taskId: 'x' }, options);
      expect([get.status, get.message.error?.code]).toEqual([404, -32601]);
    } finally {
      await disposeServers([without]);
    }
  }, 30_000);
});
