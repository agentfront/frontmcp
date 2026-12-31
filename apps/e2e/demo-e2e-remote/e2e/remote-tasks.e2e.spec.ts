/**
 * Background tasks of a remote that is the official MCP server package, in a process of its own: through a gateway with
 * `App.remote()`, and with `McpStatelessClient`. Each tool runs once, whatever its call waits for.
 */
import { McpStatelessClient, RemoteTaskWaitError, TASKS_CLIENT_CAPABILITY } from '@frontmcp/sdk';
import { expect, test, TestServer } from '@frontmcp/testing';

let official: TestServer;
const gatewayEnv: Record<string, string> = {};

beforeAll(async () => {
  official = await TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-remote/src/official-server/main.ts',
    project: 'demo-e2e-remote',
    port: 0,
    startupTimeout: 60_000,
    healthCheckPath: '/',
  });
  gatewayEnv['OFFICIAL_PORT'] = String(official.info.port);
}, 120_000);

afterAll(() => official?.stop());

/** What `act` adds to the counts of the remote. */
async function runsDuring(act: () => Promise<unknown>): Promise<Record<string, number>> {
  const counts = async () => (await (await fetch(`${official.info.baseUrl}/runs`)).json()) as Record<string, number>;
  const before = await counts();
  await act();
  const after = await counts();
  return Object.fromEntries(
    Object.entries(after)
      .map(([name, count]) => [name, count - (before[name] ?? 0)] as const)
      .filter(([, count]) => count > 0),
  );
}

test.describe('App.remote() to a server whose tools run as tasks', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-remote/src/main-tasks.ts',
    project: 'demo-e2e-remote',
    port: 0,
    publicMode: true,
    startupTimeout: 60_000,
    env: gatewayEnv,
  });

  test('waits for a task longer than one request may take', async ({ mcp }) => {
    const runs = await runsDuring(async () => {
      const result = await mcp.tools.call('waits.export', { ms: 2_500 });
      expect(result).toBeSuccessful();
      expect(result.text()).toBe('exported');
    });
    expect(runs).toEqual({ export: 1 });
  });

  test('tells the remote that pages are shown only with client.ui, and serves its page', async ({ mcp }) => {
    const declaredBy = async (app: string) => {
      const declared = JSON.parse((await mcp.tools.call(`${app}.card`, {})).text() ?? '{}');
      return declared.extensions?.['io.modelcontextprotocol/ui'];
    };

    expect(await declaredBy('shows-pages')).toEqual({ mimeTypes: ['text/html;profile=mcp-app'] });
    expect(await declaredBy('waits')).toBeUndefined();
    expect((await mcp.resources.read('ui://official/card.html')).text()).toBe('<p>Card</p>');
  });

  test('answers the questions of a task through client.input', async ({ mcp }) => {
    const runs = await runsDuring(async () => {
      const result = await mcp.tools.call('answers.confirm', {});
      expect(JSON.parse(result.text() ?? '')).toEqual({
        first: { action: 'accept', content: { ok: true } },
        second: { action: 'accept', content: { ok: false } },
      });
    });
    expect(runs).toEqual({ confirm: 1 });
  });

  test('waits for a remote that is away for some seconds, without a second run', async ({ mcp }) => {
    const runs = await runsDuring(async () => {
      const result = await mcp.tools.call('waits.export', { ms: 100, awayMs: 3_000 });
      expect(result.text()).toBe('exported');
    });
    expect(runs).toEqual({ export: 1 });
  });

  test('calls a tool whose answer was lost again only when it changes nothing', async ({ mcp }) => {
    const runs = await runsDuring(async () => {
      expect(await mcp.tools.call('waits.pay', {})).toBeError();
      expect((await mcp.tools.call('waits.look', {})).text()).toBe('look: 2');
    });
    expect(runs).toEqual({ pay: 1, look: 2 });
  });

  test('stops the task when its question cannot be answered', async ({ mcp }) => {
    const runs = await runsDuring(async () => {
      expect(await mcp.tools.call('fails-to-answer.confirm', {})).toBeError();
    });
    expect(runs).toEqual({ confirm: 1, cancelled: 1 });
  });

  test('fails when the task is not done in time, and stops it', async ({ mcp }) => {
    const late = await runsDuring(async () => {
      expect(await mcp.tools.call('hurries.export', { ms: 20_000 })).toBeError();
    });
    expect(late).toEqual({ export: 1, cancelled: 1 });
  });

  test('declares no tasks with tasks: false, so the remote starts none', async ({ mcp }) => {
    const runs = await runsDuring(async () => {
      expect(await mcp.tools.call('declares-none.export', { ms: 1 })).toBeError();
    });
    expect(runs['cancelled']).toBeUndefined();
  });
});

describe('McpStatelessClient with the tasks of the official server', () => {
  const connect = () =>
    new McpStatelessClient({ url: `${official.info.baseUrl}/mcp`, capabilities: TASKS_CLIENT_CAPABILITY });

  it('leaves a task and takes it up again in another client, without a second run', async () => {
    const runs = await runsDuring(async () => {
      const left = await connect()
        .callTool('export', { ms: 1_500 }, { maxWaitMs: 300 })
        .catch((error: unknown) => error);
      expect(left).toBeInstanceOf(RemoteTaskWaitError);

      const saved = JSON.stringify((left as RemoteTaskWaitError).task);
      expect(await connect().resumeTask(JSON.parse(saved)).wait()).toMatchObject({ content: [{ text: 'exported' }] });
    });
    expect(runs).toEqual({ export: 1 });
  });

  it('asks a question once over several waits, and sends the late answer', async () => {
    const asked: unknown[] = [];
    const onElicit = async ({ message }: Record<string, unknown>) => {
      asked.push(message);
      await new Promise((resolve) => setTimeout(resolve, 700));
      return { action: 'accept', content: { ok: true } };
    };
    const capabilities = { ...TASKS_CLIENT_CAPABILITY, elicitation: { form: {} } };
    const url = `${official.info.baseUrl}/mcp`;
    const started = await new McpStatelessClient({ url, capabilities, handlers: { onElicit } }).startTool('confirm');
    if (started.kind !== 'task') throw new Error('No task');

    await expect(started.task.wait({ maxWaitMs: 400 })).rejects.toBeInstanceOf(RemoteTaskWaitError);
    await started.task.wait();
    expect(asked).toEqual(['Export?', 'Really?']);
  });

  it('cancels a task', async () => {
    const started = await connect().startTool('export', { ms: 20_000 });
    if (started.kind !== 'task') throw new Error('No task');
    await started.task.cancel();
    await expect(started.task.wait()).rejects.toThrow('was cancelled');
  });

  it('waits also when the server grants no news of the task', async () => {
    const result = await connect().callTool('export', { ms: 300 }, { listen: true });
    expect(result).toMatchObject({ content: [{ text: 'exported' }] });
  });
});
