/**
 * CodeCall's discovery and `tools/list` show a caller the same tools: a list has no arguments, so a rule on `input.*`
 * that leaves a value out keeps its tool in both, and each call is judged with its arguments.
 */
import 'reflect-metadata';

import { App, connect, LogLevel, Tool, ToolContext, z, type CallToolResult, type DirectClient } from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

const when = (op: string, value: unknown) => ({ attributes: { conditions: [{ path: 'input.env', op, value }] } });
const RULES: Record<string, unknown> = {
  deploy: when('neq', 'prod'),
  restart: { not: when('eq', 'prod') },
  preview: when('eq', 'dev'),
  drop: { roles: { any: ['admin'] } },
};

function toolOf(name: string) {
  @Tool({
    name,
    description: `The tool ${name} of the service`,
    inputSchema: { env: z.string().optional() },
    authorities: RULES[name],
  } as never)
  class ServiceTool extends ToolContext {
    async execute(_input: unknown) {
      return { ran: name };
    }
  }
  return ServiceTool;
}

@App({
  id: 'ops',
  name: 'Ops',
  tools: Object.keys(RULES).map(toolOf),
  plugins: [CodeCallPlugin.init({ mode: 'metadata_driven' })],
})
class OpsApp {}

describe('CodeCall and tools/list on a rule that reads the arguments', () => {
  const names = Object.keys(RULES);
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect(
      {
        info: { name: 'codecall-listed', version: '1.0.0' },
        apps: [OpsApp],
        authorities: { claimsMapping: { roles: 'roles' } },
        logging: { level: LogLevel.Off },
      },
      { session: { id: 'codecall-listed', user: { sub: 'ada' } } },
    );
  });

  afterAll(() => client.close());

  async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
    return ((await client.callTool(name, args)) as CallToolResult).structuredContent as T;
  }
  const known = (tools: Array<{ name: string }>) => names.filter((name) => tools.some((tool) => tool.name === name));

  it('show the same tools', async () => {
    const listed = known((await client.listTools()) as unknown as Array<{ name: string }>);
    const found = await call<{ tools: Array<{ name: string }> }>('codecall.search', {
      queries: ['the tool of the service'],
      minRelevanceScore: 0,
    });
    const described = await call<{ tools: Array<{ name: string }> }>('codecall.describe', { toolNames: names });
    const { result } = await call<{ result: string[] }>('codecall.execute', {
      script: `return ${JSON.stringify(names)}.filter((name) => getTool(name) !== undefined);`,
    });

    expect(listed).toEqual(['deploy', 'restart']);
    expect({ found: known(found.tools), described: known(described.tools), result }).toEqual({
      found: listed,
      described: listed,
      result: listed,
    });
  });

  it('judge a call with its arguments', async () => {
    const run = (env: string) =>
      call<{ result: unknown }>('codecall.execute', {
        script: `return await callTool('deploy', { env: '${env}' }, { throwOnError: false });`,
      });

    expect(await run('dev')).toMatchObject({ result: { success: true } });
    expect(await run('prod')).toMatchObject({ result: { success: false } });
  });
});
