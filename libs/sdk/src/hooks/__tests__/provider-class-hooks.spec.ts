/**
 * The hooks of a provider are those of the class it names. Those that never run are named in a warning; under
 * `future.strictProviderHooks` they run, or the provider is refused.
 */
import 'reflect-metadata';

import { AsyncWith } from '@frontmcp/di';

import { serveWithWarnings } from '../../__test-utils__/helpers/logged-warnings.helpers';
import { type DirectMcpServer } from '../../direct/direct.types';
import {
  Agent,
  AgentContext,
  App,
  createContainer,
  Provider,
  ProviderScope,
  Tool,
  ToolContext,
  ToolHook,
  type AgentType,
  type FrontMcpContainer,
  type ProviderType,
} from '../../index';

const runs: string[] = [];
const servers: DirectMcpServer[] = [];

class Gate {
  constructor(readonly name = 'gate') {}

  @ToolHook.Will('execute')
  check() {
    runs.push(this.name);
  }
}

class StrictGate extends Gate {}

class NoGate {}

@AsyncWith(() => [])
@Provider({ name: 'empty-with', scope: ProviderScope.CONTEXT })
class EmptyWithGate {
  static async with(): Promise<unknown> {
    return undefined;
  }

  @ToolHook.Will('execute')
  check() {
    runs.push('empty-with');
  }
}

@Tool({ name: 'report', inputSchema: {} })
class ReportTool extends ToolContext {
  async execute() {
    runs.push('execute');
    return { ok: true };
  }
}

const factory = (provide: unknown, useFactory: () => unknown, scope = ProviderScope.CONTEXT) =>
  ({ name: 'gate', provide, scope, inject: () => [] as const, useFactory }) as ProviderType;

async function serve(
  providers: ProviderType[],
  options: { strict: boolean; agents?: AgentType[]; container?: FrontMcpContainer },
) {
  const { strict, agents, ...more } = options;

  @App({ id: 'reports', name: 'Reports', tools: [ReportTool], providers, agents })
  class ReportsApp {}

  const served = await serveWithWarnings({
    apps: [ReportsApp],
    ...(strict && { future: { strictProviderHooks: true } }),
    ...more,
  });
  servers.push(served.server);
  return served;
}

const about = (warnings: string[]) => warnings.filter((message) => message.includes('strictProviderHooks'));

beforeEach(() => {
  runs.length = 0;
});

afterEach(async () => {
  for (const server of servers.splice(0)) await server.dispose();
});

describe('a CONTEXT-scoped provider with a factory or a value', () => {
  const providers: Array<[string, () => ProviderType]> = [
    ['useFactory', () => factory(Gate, () => new Gate())],
    ['useFactory that gives a subclass', () => factory(Gate, () => new StrictGate())],
    [
      'useValue',
      () => ({ name: 'gate', provide: Gate, scope: ProviderScope.CONTEXT, useValue: new Gate() }) as ProviderType,
    ],
  ];

  it.each(providers)('with %s: names the hooks that do not run once at startup', async (_kind, provider) => {
    const { server, warnings } = await serve([provider()], { strict: false });
    await server.callTool('report', {});
    await server.callTool('report', {});

    expect(runs).toEqual(['execute', 'execute']);
    expect(about(warnings)).toEqual([
      expect.stringContaining(`"Gate" declares hooks that never run: check() (will 'execute' of tools:call-tool)`),
    ]);
  });

  it.each(providers)('with %s: runs the hooks under the option', async (_kind, provider) => {
    const { server, warnings } = await serve([provider()], { strict: true });
    await server.callTool('report', {});

    expect(runs).toEqual(['gate', 'execute']);
    expect(about(warnings)).toEqual([]);
  });

  it('runs a hook once when two providers give one instance', async () => {
    const shared = new StrictGate('shared');
    const { server } = await serve([factory(Gate, () => shared), factory(StrictGate, () => shared)], { strict: true });
    await server.callTool('report', {});

    expect(runs).toEqual(['shared', 'execute']);
  });

  it.each([
    ['nothing', () => undefined],
    ['an instance of another class', () => new NoGate()],
  ])('fails the call under the option when the factory gives %s', async (_what, give) => {
    const { server } = await serve([factory(Gate, give)], { strict: true });

    await expect(server.callTool('report', {})).rejects.toThrow();
    expect(runs).toEqual([]);
  });

  it('names a class with hooks that a provider under a symbol builds', async () => {
    const provider = factory(Symbol('gate'), () => new Gate());
    const { server, warnings } = await serve([provider], { strict: false });
    await server.callTool('report', {});
    await server.callTool('report', {});

    expect(runs).toEqual(['execute', 'execute']);
    expect(about(warnings)).toEqual([expect.stringContaining('{ provide: Gate, useFactory }')]);
  });

  it('refuses a class with hooks that a provider under a symbol builds, under the option', async () => {
    const { server } = await serve([factory(Symbol('gate'), () => new Gate())], { strict: true });

    await expect(server.callTool('report', {})).rejects.toThrow();
    expect(runs).toEqual([]);
  });
});

describe('a CONTEXT-scoped provider whose static with() gives nothing', () => {
  it('goes on without the hook and says so once', async () => {
    const { server, warnings } = await serve([EmptyWithGate], { strict: false });
    await server.callTool('report', {});
    await server.callTool('report', {});

    expect(runs).toEqual(['execute', 'execute']);
    expect(about(warnings)).toEqual([expect.stringContaining('the provider gave undefined')]);
  });

  it('fails the call under the option', async () => {
    const { server } = await serve([EmptyWithGate], { strict: true });

    await expect(server.callTool('report', {})).rejects.toThrow();
    expect(runs).toEqual([]);
  });
});

describe('a GLOBAL provider that gives no instance with the hooks of its class', () => {
  it.each([
    ['nothing', () => undefined],
    ['an instance of another class', () => new NoGate()],
  ])('gives %s: a warning, or no start under the option', async (_what, give) => {
    const provider = () => factory(Gate, give, ProviderScope.GLOBAL);
    const { server, warnings } = await serve([provider()], { strict: false });
    await server.callTool('report', {});

    expect(runs).toEqual(['execute']);
    expect(about(warnings)).toEqual([expect.stringContaining('gave no instance of the class "Gate"')]);
    await expect(serve([provider()], { strict: true })).rejects.toThrow('declares hooks that never run');
  });

  it('is accepted when useClass names the class without the hooks', async () => {
    const provider = { name: 'gate', provide: Gate, useClass: NoGate } as unknown as ProviderType;
    const { warnings } = await serve([provider], { strict: true });

    expect(about(warnings)).toEqual([]);
  });

  it('is accepted on a container whose useClass names the class without the hooks', async () => {
    const provider = { name: 'gate', provide: Gate, useClass: NoGate } as unknown as ProviderType;
    const container = await createContainer({ providers: [provider] });
    const { warnings } = await serve([], { strict: true, container });

    expect(about(warnings)).toEqual([]);
    await container.dispose();
  });
});

describe('the providers of an @Agent', () => {
  @Provider({ name: 'agent-gate' })
  class AgentGate extends Gate {
    constructor() {
      super('agent-gate');
    }
  }

  const callsReportOnce = {
    completion: async ({ messages }: { messages: Array<{ role: string; content: string | null }> }) =>
      messages.at(-1)?.role === 'tool'
        ? { content: 'done', finishReason: 'stop' as const }
        : {
            content: null,
            finishReason: 'tool_calls' as const,
            toolCalls: [{ id: 'call-1', name: 'report', arguments: {} }],
          },
  };

  @Agent({
    name: 'reporter',
    inputSchema: {},
    llm: { adapter: callsReportOnce },
    providers: [AgentGate],
    tools: [ReportTool],
  })
  class ReporterAgent extends AgentContext {}

  it.each([
    { strict: false, expected: ['execute'], named: 1 },
    { strict: true, expected: ['agent-gate', 'execute'], named: 0 },
  ])('hook the tools of the agent under the option only: $strict', async ({ strict, expected, named }) => {
    const { server, warnings } = await serve([], { strict, agents: [ReporterAgent] });
    await server.callTool('invoke_reporter', {});

    expect(runs).toEqual(expected);
    expect(about(warnings)).toHaveLength(named);
  });
});
