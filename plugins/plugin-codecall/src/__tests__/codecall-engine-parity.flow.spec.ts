/** `codecall.execute` answers a script the same in Node's double VM and in Enclave's interpreter, which browser builds run. */
import 'reflect-metadata';

import { type CallToolResult } from '@frontmcp/protocol';
import { Client } from '@frontmcp/protocol/client';
import { App, createInMemoryServer, FrontMcpInstance, LogLevel, Tool, ToolContext, z } from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

jest.setTimeout(30000);

type Engine = 'node' | 'browser' | 'interpreter';

let mockEngine: Engine = 'node';

jest.mock('#node-vm-enclave', () => ({
  get nodeVmEnclave() {
    return mockEngine === 'browser'
      ? jest.requireActual('../services/runtime/browser-node-vm-enclave').nodeVmEnclave
      : jest.requireActual('../services/runtime/node-vm-enclave').nodeVmEnclave;
  },
}));

const executed: string[] = [];

@Tool({ name: 'users.get', description: 'Gets a user', inputSchema: { id: z.number() } })
class GetUserTool extends ToolContext {
  async execute(input: { id: number }) {
    executed.push(`users.get ${input.id}`);
    return { id: input.id, name: `user-${input.id}`, tags: ['a', 'b'] };
  }
}

@Tool({ name: 'users.fail', description: 'Fails', inputSchema: { id: z.number() } })
class FailingTool extends ToolContext {
  async execute(input: { id: number }): Promise<never> {
    executed.push(`users.fail ${input.id}`);
    return this.fail(new Error('internal'));
  }
}

@Tool({ name: 'users.slow', description: 'Answers after the timeout', inputSchema: {} })
class SlowTool extends ToolContext {
  async execute() {
    executed.push('users.slow');
    await new Promise((resolve) => setTimeout(resolve, 900));
    return { slow: true };
  }
}

async function startServer(engine: Engine) {
  mockEngine = engine;
  const runtime = engine === 'interpreter' ? 'interpreter' : 'node-vm';

  @App({
    id: 'parity-app',
    name: 'Parity App',
    tools: [GetUserTool, FailingTool, SlowTool],
    plugins: [CodeCallPlugin.init({ mode: 'codecall_only', vm: { runtime, timeoutMs: 600, maxToolCalls: 6 } })],
  })
  class ParityApp {}

  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'codecall-parity', version: '1.0.0' },
    apps: [ParityApp],
    logging: { level: LogLevel.Off },
  });
  const scope = instance.getScopes()[0];
  if (!scope) throw new Error('the server config produced no scope');
  const { clientTransport, close } = await createInMemoryServer(scope as Parameters<typeof createInMemoryServer>[0]);
  const client = new Client({ name: 'codecall-parity-spec', version: '1.0.0' });
  await client.connect(clientTransport);

  return {
    async answer(script: string) {
      executed.length = 0;
      const { isError, structuredContent } = (await client.callTool({
        name: 'codecall.execute',
        arguments: { script },
      })) as CallToolResult;
      return { isError, answer: withoutRunDetails(structuredContent), executed: [...executed] };
    },
    async close() {
      await client.close();
      await close();
    },
  };
}

const RUN_DETAILS = new Set(['runId', 'durationMs', 'startedAt', 'startMs', 'duration']);

/** An answer without its run id and its times, which a trace line gives as `, 2 ms`. */
function withoutRunDetails(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/, \d+ ms/, '');
  if (Array.isArray(value)) return value.map(withoutRunDetails);
  if (typeof value !== 'object' || value === null) return value;
  const kept = Object.entries(value).filter(([key]) => !RUN_DETAILS.has(key));
  return Object.fromEntries(kept.map(([key, item]) => [key, withoutRunDetails(item)]));
}

const SCRIPTS: ReadonlyArray<[name: string, status: string, script: string]> = [
  ['Array.from with a function', 'ok', 'return Array.from({ length: 31 }, (_, index) => index * 2);'],
  ['replace with a function', 'ok', "return 'a-b-c'.replaceAll('-', (match) => match + match);"],
  [
    'a chain of tool calls and array methods',
    'ok',
    `const users = [];
     for (const id of [1, 2, 3]) users.push(await callTool('users.get', { id }));
     return users.filter((user) => user.id > 1).map(({ name, tags: [first] }) => ({ name, first }));`,
  ],
  [
    'a property of undefined',
    'runtime_error',
    "const user = await callTool('users.get', { id: 1 }); return user.manager.name;",
  ],
  [
    'a method that is not there',
    'runtime_error',
    "const user = await callTool('users.get', { id: 1 }); return user.tags.first();",
  ],
  [
    'a caught mistake',
    'ok',
    'const user = {}; try { return user.manager.name; } catch (error) { return `${error.name}: ${error.message}`; }',
  ],
  ['a variable before its declaration', 'runtime_error', 'const total = price * 2; const price = 1; return total;'],
  ['a tool failure', 'tool_error', "return await callTool('users.fail', { id: 1 });"],
  ['a tool failure as a result', 'ok', "return await callTool('users.fail', { id: 1 }, { throwOnError: false });"],
  [
    'more tool calls than allowed',
    'runtime_error',
    "for (const id of [1, 2, 3, 4, 5, 6, 7]) { await callTool('users.get', { id }); } return 'done';",
  ],
  [
    'more getTool calls than allowed',
    'runtime_error',
    "return Array.from({ length: 5000 }, () => getTool('users.get').name).length;",
  ],
  [
    'a parallel batch',
    'ok',
    `return await parallel([1, 2, 3], async (id) => {
       const user = await callTool('users.get', { id });
       return (await callTool('users.get', { id: user.id + 10 })).name;
     });`,
  ],
  [
    'a parallel batch with a failure',
    'tool_error',
    `return await parallel([1, 2, 3], async (id) => {
       if (id === 2) { return await callTool('users.fail', { id }); }
       return await callTool('users.get', { id });
     });`,
  ],
  [
    'more than 100 parallel items',
    'runtime_error',
    'return await parallel(Array.from({ length: 101 }, (_, index) => index), async (index) => index);',
  ],
  ['a thrown object', 'runtime_error', "throw { message: 'No stock', code: 'NO_STOCK' };"],
];

const SLOW_TOOL_SCRIPT = "return await callTool('users.slow', {});";

describe("codecall.execute on Node's double VM and on the interpreter", () => {
  const servers = {} as Record<Engine, Awaited<ReturnType<typeof startServer>>>;

  beforeAll(async () => {
    for (const engine of ['node', 'browser', 'interpreter'] as const) servers[engine] = await startServer(engine);
  });

  afterAll(async () => {
    await Promise.all(Object.values(servers).map((server) => server.close()));
  });

  it.each(SCRIPTS)('gives the same answer for %s', async (_name, status, script) => {
    const onNode = await servers.node.answer(script);
    expect(onNode.answer).toEqual(expect.objectContaining({ status }));

    expect(await servers.browser.answer(script)).toEqual(onNode);
    expect(await servers.interpreter.answer(script)).toEqual(onNode);
  });

  it('gives a tool that answers after the timeout its grace period in Node and in a browser build', async () => {
    const onNode = await servers.node.answer(SLOW_TOOL_SCRIPT);
    expect(onNode.answer).toEqual(expect.objectContaining({ status: 'ok', result: { slow: true } }));

    expect(await servers.browser.answer(SLOW_TOOL_SCRIPT)).toEqual(onNode);
  });

  it("ends the script at the timeout with vm.runtime 'interpreter'", async () => {
    const { answer } = await servers.interpreter.answer(SLOW_TOOL_SCRIPT);

    expect(answer).toEqual(expect.objectContaining({ status: 'timeout' }));
  });
});
