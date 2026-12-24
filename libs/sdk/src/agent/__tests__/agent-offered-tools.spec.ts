/**
 * The tools an agent's model is given follow the caller of the run, as `tools/list` does: none that is off or whose
 * `authorities` refuse the caller, for the agent's own tools and the inherited ones, and for an anonymous caller no
 * inherited one that `publicAccess` leaves out. A tool whose rule reads its arguments is given: a call with the right
 * ones runs. The error for a name the agent does not have lists the same tools.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import {
  Agent,
  AgentContext,
  App,
  Tool,
  ToolContext,
  type AgentLlmAdapter,
  type FrontMcpConfigInput,
} from '../../common';

let isBetaOn = false;
const beta = { get: () => isBetaOn, subscribe: () => () => undefined };
const STAFF = { roles: { any: ['staff'] } };
const OWN_CITY = { attributes: { conditions: [{ path: 'claims.city', op: 'eq', value: { fromInput: 'city' } }] } };

function tool(name: string, options: Record<string, unknown> = {}) {
  @Tool({ name, inputSchema: { city: z.string().optional() }, ...options })
  class NamedTool extends ToolContext {
    async execute(_input: { city?: string }) {
      return {};
    }
  }
  return NamedTool;
}

let offered: string[] = [];
let namesInError: string[] | undefined;
/** Records the tools it is given, and those the error for an unknown one names. */
const recordingModel: AgentLlmAdapter = {
  completion: async ({ messages }, tools) => {
    offered = (tools ?? []).map(({ name }) => name).sort();
    const error = messages.find(({ role }) => role === 'tool')?.content;
    if (error == null) {
      return {
        content: null,
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'c1', name: 'no_such_tool', arguments: {} }],
      };
    }
    namesInError = /Available tools: \[(.*?)\]/.exec(error)?.[1].split(', ').sort();
    return { content: '{}', finishReason: 'stop' };
  },
};

function clerk(name: string, useToolFlow: boolean) {
  @Agent({
    name,
    description: 'Answers questions about the city',
    inputSchema: {},
    llm: { adapter: recordingModel },
    tools: [
      tool('own_open'),
      tool('own_beta', { enabled: beta }),
      tool('own_staff', { authorities: STAFF }),
      tool('own_city', { authorities: OWN_CITY }),
    ],
    execution: { inheritParentTools: true, useToolFlow },
  })
  class ClerkAgent extends AgentContext {}
  return ClerkAgent;
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [tool('app_open'), tool('app_beta', { enabled: beta }), tool('app_staff', { authorities: STAFF })],
  agents: [clerk('clerk', true), clerk('clerk_direct', false)],
})
class DeskApp {}

describe("the tools an agent's model is given", () => {
  let server: TestFetchServer;
  let publicServer: TestFetchServer;
  let bearerOf: (roles: string[]) => Promise<Record<string, string>>;

  beforeAll(async () => {
    const idp = await createTestJwtIssuer('http://127.0.0.1:9');
    bearerOf = async (roles) => ({ authorization: `Bearer ${await idp.sign({ roles, city: 'Oslo' }, 'ada')}` });
    const serverWith = (auth: Record<string, unknown>) =>
      createTestFetchServer({
        info: { name: 'agent-offered-tools', version: '1.0.0' },
        apps: [DeskApp],
        auth: {
          mode: 'transparent',
          provider: idp.issuer,
          requireAudience: false,
          providerConfig: { jwks: idp.jwks },
          ...auth,
        },
        authorities: { claimsMapping: { roles: 'roles' } },
      } as unknown as FrontMcpConfigInput);
    server = await serverWith({});
    publicServer = await serverWith({
      allowAnonymous: true,
      publicAccess: { tools: ['invoke_clerk', 'invoke_clerk_direct'], prompts: [], resources: [] },
    });
  });

  afterAll(() => disposeServers([server, publicServer]));

  const givenBy = async ({ handler }: TestFetchServer, agent: string, headers: Record<string, string>) => {
    offered = [];
    namesInError = undefined;
    await rpc20260728(handler, 'tools/call', { name: `invoke_${agent}`, arguments: {} }, { headers });
    expect(namesInError).toEqual(offered);
    return offered;
  };
  const givenTo = async (agent: string, roles: string[]) => givenBy(server, agent, await bearerOf(roles));

  it.each(['clerk', 'clerk_direct'])('%s: the ones that are on and that the caller may use', async (agent) => {
    isBetaOn = false;
    expect(await givenTo(agent, [])).toEqual(['app_open', 'own_city', 'own_open']);
    expect(await givenTo(agent, ['staff'])).toEqual(['app_open', 'app_staff', 'own_city', 'own_open', 'own_staff']);

    isBetaOn = true;
    expect(await givenTo(agent, [])).toEqual(['app_beta', 'app_open', 'own_beta', 'own_city', 'own_open']);
  });

  it.each(['clerk', 'clerk_direct'])(
    "%s, for an anonymous caller: the agent's own and the inherited ones `publicAccess` lists",
    async (agent) => {
      isBetaOn = false;
      expect(await givenBy(publicServer, agent, {})).toEqual(['own_city', 'own_open']);
      expect(await givenBy(publicServer, agent, await bearerOf([]))).toEqual(['app_open', 'own_city', 'own_open']);
    },
  );
});
