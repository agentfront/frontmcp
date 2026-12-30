import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  Agent,
  AgentContext,
  App,
  FrontMcpInstance,
  LogLevel,
  Plugin,
  Tool,
  ToolContext,
  ToolHook,
  type DirectMcpServer,
  type FlowCtxOf,
} from '../../index';

/** The functions of an input schema run once for a call, so a transform may return another type. */

const parses: string[] = [];
const answering = { completion: async () => ({ content: 'done', finishReason: 'stop' as const }) };

const dayInput = (entry: string) => ({
  day: z.string().transform((text) => {
    parses.push(entry);
    return new Date(text);
  }),
});

const authorities = { attributes: { conditions: [{ path: 'user.sub', op: 'eq' as const, value: 'ada' }] } };

@Tool({ name: 'plan_day', inputSchema: dayInput('plan_day'), authorities })
class PlanDayTool extends ToolContext {
  async execute({ day }: { day: Date }) {
    return { year: day.getUTCFullYear() };
  }
}

@Agent({ name: 'planner', inputSchema: dayInput('planner'), llm: { adapter: answering }, authorities })
class PlannerAgent extends AgentContext {
  override async execute({ day }: { day: Date }): Promise<never> {
    return { year: day.getUTCFullYear() } as never;
  }
}

@Plugin({ name: 'next-year' })
class NextYearPlugin {
  @ToolHook.Did('checkEntryAuthorities')
  async change(flowCtx: FlowCtxOf<'tools:call-tool'>) {
    const args = flowCtx.state.required.input.arguments as { day: string } | undefined;
    if (args?.day.startsWith('1999')) args.day = '2000-01-01';
  }
}

@App({ id: 'calendar', name: 'Calendar', tools: [PlanDayTool], agents: [PlannerAgent], plugins: [NextYearPlugin] })
class CalendarApp {}

describe('the input schema of a call', () => {
  let server: DirectMcpServer;
  const authContext = { sessionId: 'session-ada', user: { sub: 'ada' } };

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'parsed-once', version: '1.0.0' },
      apps: [CalendarApp],
      authorities: {},
      logging: { level: LogLevel.Off },
    });
  });

  beforeEach(() => {
    parses.length = 0;
  });

  afterAll(() => server.dispose());

  it.each([
    ['plan_day', 'plan_day'],
    ['invoke_planner', 'planner'],
  ])('runs once for %s, whose rules and code get the same value', async (tool, entry) => {
    const result = await server.callTool(tool, { day: '2026-12-01' }, { authContext });

    expect(result.structuredContent).toEqual({ year: 2026 });
    expect(parses).toEqual([entry]);
  });

  it('runs again when a hook changed the arguments in between', async () => {
    const result = await server.callTool('plan_day', { day: '1999-12-31' }, { authContext });

    expect(result.structuredContent).toEqual({ year: 2000 });
    expect(parses).toEqual(['plan_day', 'plan_day']);
  });
});
