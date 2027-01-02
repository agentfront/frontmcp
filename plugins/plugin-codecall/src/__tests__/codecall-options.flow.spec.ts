/**
 * CodeCall options that 1.9.1 accepted and ignored (#767), driven through a real server: `topK`,
 * `maxDefinitions`, `vm.allowLoops` and `embedding.synonymExpansion: false`, and `console`, which the
 * sandbox never gives a script.
 */
import 'reflect-metadata';

import { type CallToolResult } from '@frontmcp/protocol';
import { Client } from '@frontmcp/protocol/client';
import { App, createInMemoryServer, FrontMcpInstance, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallPluginOptionsInput } from '../codecall.types';

const TICKET_TOOLS = [
  ['create_ticket', 'Create a new support ticket'],
  ['get_ticket', 'Get a support ticket by id'],
  ['close_ticket', 'Close a support ticket'],
  ['assign_ticket', 'Assign a support ticket to an agent'],
  ['tag_ticket', 'Tag a support ticket'],
  ['comment_ticket', 'Comment on a support ticket'],
  ['reopen_ticket', 'Reopen a closed support ticket'],
] as const;

function ticketTool(name: string, description: string) {
  @Tool({ name, description, inputSchema: {} })
  class TicketTool extends ToolContext {
    async execute() {
      return { ran: name };
    }
  }
  return TicketTool;
}

interface CodeCallServer {
  client: Client;
  close(): Promise<void>;
}

type CodeCallPluginRecord = ReturnType<typeof CodeCallPlugin.init>;

async function startCodeCallServer(codecallPlugin: CodeCallPluginRecord): Promise<CodeCallServer> {
  @App({
    id: 'desk',
    name: 'Desk',
    tools: TICKET_TOOLS.map(([name, description]) => ticketTool(name, description)),
    plugins: [codecallPlugin],
  })
  class DeskApp {}

  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'codecall-options', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
  });
  const scope = instance.getScopes()[0];
  if (!scope) throw new Error('the server config produced no scope');

  const { clientTransport, close } = await createInMemoryServer(scope as Parameters<typeof createInMemoryServer>[0]);
  const client = new Client({ name: 'codecall-options-spec', version: '1.0.0' });
  await client.connect(clientTransport);

  return {
    client,
    async close() {
      await client.close();
      await close();
    },
  };
}

function readStructured<T>(result: CallToolResult): T {
  if (result.structuredContent) return result.structuredContent as T;
  const [first] = result.content;
  if (first?.type !== 'text') throw new Error('the tool returned no text content');
  return JSON.parse(first.text) as T;
}

function useCodeCallServer(
  codecallOptions: CodeCallPluginOptionsInput,
  codecallPlugin: CodeCallPluginRecord = CodeCallPlugin.init(codecallOptions),
): () => CodeCallServer {
  let server: CodeCallServer | undefined;

  beforeAll(async () => {
    server = await startCodeCallServer(codecallPlugin);
  });

  afterAll(async () => {
    await server?.close();
  });

  return () => {
    if (!server) throw new Error('the CodeCall server has not started');
    return server;
  };
}

async function callCodeCall(server: CodeCallServer, name: string, args: Record<string, unknown>) {
  return (await server.client.callTool({ name, arguments: args })) as CallToolResult;
}

async function searchToolNames(server: CodeCallServer, args: Record<string, unknown>): Promise<string[]> {
  const result = await callCodeCall(server, 'codecall.search', args);
  return readStructured<{ tools: Array<{ name: string }> }>(result).tools.map((tool) => tool.name);
}

async function runScript(server: CodeCallServer, script: string): Promise<{ status: string; error?: unknown }> {
  return readStructured(await callCodeCall(server, 'codecall.execute', { script }));
}

describe('CodeCall topK', () => {
  const server = useCodeCallServer({ mode: 'codecall_only', topK: 2 });

  it('limits results per query to the plugin topK when the call names none', async () => {
    expect(await searchToolNames(server(), { queries: ['support ticket'], minRelevanceScore: 0 })).toHaveLength(2);
  });

  it('lets a call ask for more results', async () => {
    expect(
      await searchToolNames(server(), { queries: ['support ticket'], minRelevanceScore: 0, topK: 5 }),
    ).toHaveLength(5);
  });
});

describe('CodeCall maxDefinitions', () => {
  const server = useCodeCallServer({ mode: 'codecall_only', maxDefinitions: 2 });

  it('refuses a describe call that names more tools than maxDefinitions', async () => {
    const result = await callCodeCall(server(), 'codecall.describe', {
      toolNames: ['create_ticket', 'get_ticket', 'close_ticket'],
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('at most 2 tools per call');
  });

  it('counts a name that reaches no tool too', async () => {
    const result = await callCodeCall(server(), 'codecall.describe', {
      toolNames: ['create_ticket', 'get_ticket', 'no_such_ticket'],
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('at most 2 tools per call');
  });

  it('refuses a name longer than 512 characters', async () => {
    const result = await callCodeCall(server(), 'codecall.describe', { toolNames: ['a'.repeat(513)] });

    expect(result.isError).toBe(true);
  });

  it('describes up to maxDefinitions tools', async () => {
    const result = await callCodeCall(server(), 'codecall.describe', { toolNames: ['create_ticket', 'get_ticket'] });

    expect(result.isError).toBeFalsy();
    expect(readStructured<{ tools: unknown[] }>(result).tools).toHaveLength(2);
  });
});

describe('CodeCall vm.allowLoops', () => {
  const FOR_LOOP = 'let total = 0;\nfor (let i = 0; i < 3; i++) { total += i; }\nreturn total;';

  describe('when false', () => {
    const server = useCodeCallServer({ mode: 'codecall_only', vm: { allowLoops: false } });

    it('refuses a for loop', async () => {
      const outcome = await runScript(server(), FOR_LOOP);

      expect(outcome.status).toBe('illegal_access');
      expect(JSON.stringify(outcome.error)).toContain('vm.allowLoops is false');
    });

    it('refuses a for loop in a script that parses only inside a function', async () => {
      const outcome = await runScript(
        server(),
        'const target = new.target;\nlet total = 0;\nfor (let i = 0; i < 3; i++) { total += i; }\nreturn total;',
      );

      expect(outcome.status).toBe('illegal_access');
      expect(JSON.stringify(outcome.error)).toContain('vm.allowLoops is false');
    });

    it('still runs a for-of loop', async () => {
      const outcome = await runScript(
        server(),
        'let total = 0;\nfor (const n of [1, 2, 3]) { total += n; }\nreturn total;',
      );

      expect(outcome.status).toBe('ok');
    });
  });

  describe('when true', () => {
    const server = useCodeCallServer({ mode: 'codecall_only', vm: { allowLoops: true } });

    it('runs a for loop', async () => {
      expect((await runScript(server(), FOR_LOOP)).status).toBe('ok');
    });
  });
});

describe('CodeCall console in scripts', () => {
  const server = useCodeCallServer({ mode: 'codecall_only' });

  it('refuses console with a message that names mcpLog and vm.allowConsole', async () => {
    const outcome = await runScript(server(), 'console.log("hi");\nreturn 1;');

    expect(outcome.status).toBe('illegal_access');
    expect(JSON.stringify(outcome.error)).toContain('unless vm.allowConsole is true; use mcpLog');
  });

  it('reads a field named console from a tool result', async () => {
    const outcome = await runScript(
      server(),
      'const game = { platform: { console: "ps5" } };\nreturn game.platform.console;',
    );

    expect(outcome.status).toBe('ok');
  });
});

describe('codecall.execute description', () => {
  const server = useCodeCallServer({ mode: 'codecall_only' });

  it('advertises only loops the default secure preset runs, and names console as blocked', async () => {
    const { tools } = await server().client.listTools();
    const description = tools.find((tool) => tool.name === 'codecall.execute')?.description ?? '';
    const allowedLine = description.split('\n').find((line) => line.startsWith('ALLOWED:')) ?? '';
    const blockedLine = description.split('\n').find((line) => line.startsWith('BLOCKED:')) ?? '';

    expect(allowedLine).toContain('for-of');
    expect(allowedLine).not.toMatch(/\bfor,/);
    expect(blockedLine).toContain('console');
  });
});

async function listedDescription(server: CodeCallServer, toolName: string): Promise<string> {
  const { tools } = await server.client.listTools();
  return tools.find((tool) => tool.name === toolName)?.description ?? '';
}

function lineStartingWith(text: string, prefix: string): string {
  return text.split('\n').find((line) => line.startsWith(prefix)) ?? '';
}

describe('CodeCall tool descriptions follow the effective config', () => {
  describe('by default', () => {
    const server = useCodeCallServer({ mode: 'codecall_only' });

    it('gives codecall.search the threshold its schema applies and the server topK', async () => {
      const description = await listedDescription(server(), 'codecall.search');

      expect(description).toContain('- topK?: number (default 8)');
      expect(description).toContain('- minRelevanceScore?: number (default 0.1)');
    });

    it('gives codecall.execute the limits a first script can reach, and leaves the others to the errors', async () => {
      const description = await listedDescription(server(), 'codecall.execute');

      expect(lineStartingWith(description, 'LIMITS:')).toBe('LIMITS: 3.5s, 30 calls to one tool per 2s');
      expect(description).not.toMatch(/ERRORS:|STATUS:|PAUSED:|codecall\.resume/);
    });

    it('tells codecall.execute what a script may not use, with what to use instead', async () => {
      const description = await listedDescription(server(), 'codecall.execute');

      expect(lineStartingWith(description, 'BLOCKED:')).toBe(
        'BLOCKED: for (;;), while, function (use arrow functions), regex (use string methods), ' +
          'Promise (use parallel(items, fn)), console (use mcpLog(level, message)), require, fetch, setTimeout',
      );
    });
  });

  describe('with options of its own', () => {
    const server = useCodeCallServer({
      mode: 'codecall_only',
      topK: 3,
      vm: {
        timeoutMs: 1200,
        maxToolCalls: 40,
        allowLoops: true,
        disabledGlobals: ['JSON'],
        rapidEnumerationThreshold: 20,
      },
    });

    it('gives codecall.search the configured topK', async () => {
      expect(await listedDescription(server(), 'codecall.search')).toContain('- topK?: number (default 3)');
    });

    it('gives codecall.execute the configured limits, loops and disabled globals', async () => {
      const description = await listedDescription(server(), 'codecall.execute');

      expect(lineStartingWith(description, 'LIMITS:')).toBe('LIMITS: 1.2s, 20 calls to one tool per 2s');
      expect(lineStartingWith(description, 'ALLOWED:')).toMatch(/^ALLOWED: for, for-of,/);
      expect(lineStartingWith(description, 'ALLOWED:')).not.toContain('JSON');
      expect(lineStartingWith(description, 'BLOCKED:')).toMatch(/^BLOCKED: while, .*, JSON$/);
    });
  });
});

describe('CodeCall configured through useFactory', () => {
  const server = useCodeCallServer(
    {},
    CodeCallPlugin.init({ useFactory: () => ({ mode: 'codecall_only' as const, topK: 4 }) }),
  );

  it('lists every meta-tool, described for the options the factory returned', async () => {
    const { tools } = await server().client.listTools();

    expect(tools.map((tool) => tool.name).filter((name) => name.startsWith('codecall.'))).toEqual(
      expect.arrayContaining(['codecall.search', 'codecall.describe', 'codecall.execute', 'codecall.invoke']),
    );
    expect(await listedDescription(server(), 'codecall.search')).toContain('- topK?: number (default 4)');
  });
});

describe('CodeCall vm.disabledGlobals and vm.disabledBuiltins', () => {
  const server = useCodeCallServer({
    mode: 'codecall_only',
    vm: { disabledGlobals: ['JSON'], disabledBuiltins: ['parseInt'] },
  });

  it('refuses a script that uses a disabled global', async () => {
    const outcome = await runScript(server(), 'const text = JSON.stringify({ id: 1 });\nreturn text;');

    expect(outcome.status).toBe('illegal_access');
    expect(JSON.stringify(outcome.error)).toContain('JSON is disabled by vm.disabledGlobals');
  });

  it('refuses a script that uses a disabled builtin', async () => {
    const outcome = await runScript(server(), 'const count = parseInt("42");\nreturn count;');

    expect(outcome.status).toBe('illegal_access');
    expect(JSON.stringify(outcome.error)).toContain('parseInt is disabled by vm.disabledBuiltins');
  });

  it.each([
    ['Reflect', 'use Object.keys(value) and value[key]'],
    ['Proxy', 'use a plain object'],
    ['globalThis', 'use names declared with const or let'],
  ])('refuses a script that names %s, which neither list holds', async (name, instead) => {
    const outcome = await runScript(server(), `const kind = typeof ${name};\nreturn kind;`);

    expect(outcome).toEqual({
      status: 'illegal_access',
      runId: expect.any(String),
      error: {
        message: `AgentScript validation failed:\nDISALLOWED_IDENTIFIER (line 1): ${name} is not available in CodeCall scripts; ${instead}`,
        kind: 'IllegalBuiltinAccess',
      },
    });
  });

  it('still reads a field with a disabled name', async () => {
    const outcome = await runScript(server(), 'const formats = { JSON: "json" };\nreturn formats.JSON;');

    expect(outcome.status).toBe('ok');
  });
});

describe('CodeCall iteration limit', () => {
  const server = useCodeCallServer({ mode: 'codecall_only', vm: { allowLoops: true } });
  const ITERATION_LIMIT = {
    source: 'script',
    message: 'Maximum iteration limit exceeded (10000). This limit prevents infinite loops.',
    name: 'Error',
  };

  it('ends a for loop with the same error as a for-of loop', async () => {
    const forLoop = await runScript(server(), 'let n = 0;\nfor (let i = 0; i < 10001; i++) { n += 1; }\nreturn n;');
    const forOfLoop = await runScript(
      server(),
      'const items = [1];\nfor (const item of items) { items.push(item); }\nreturn items.length;',
    );

    expect(forLoop).toEqual({ status: 'runtime_error', runId: expect.any(String), error: ITERATION_LIMIT });
    expect(forOfLoop).toEqual({ status: 'runtime_error', runId: expect.any(String), error: ITERATION_LIMIT });
  });
});

describe('CodeCall embedding.synonymExpansion', () => {
  describe('when false', () => {
    const server = useCodeCallServer({ mode: 'codecall_only', embedding: { synonymExpansion: false } });

    it('does not match synonyms', async () => {
      expect(await searchToolNames(server(), { queries: ['add issue'] })).not.toContain('create_ticket');
    });
  });

  describe('by default', () => {
    const server = useCodeCallServer({ mode: 'codecall_only' });

    it('matches synonyms', async () => {
      expect(await searchToolNames(server(), { queries: ['add issue'] })).toContain('create_ticket');
    });
  });
});
