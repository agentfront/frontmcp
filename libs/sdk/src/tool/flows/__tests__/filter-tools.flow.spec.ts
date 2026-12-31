/**
 * The `tools:filter` flow says which of the given tools are on for the caller: those whose `enabled` is on, less those a
 * plugin's `filterTools` hook takes out, and for an anonymous caller those `publicAccess` does not list. A loaded skill
 * reports the others as missing, and a skill search as not available.
 */
import 'reflect-metadata';

import { createTestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  DynamicPlugin,
  FlowHooksOf,
  LogLevel,
  Plugin,
  Skill,
  SkillContext,
  Tool,
  ToolContext,
  type FlowCtxOf,
  type FrontMcpConfigInput,
} from '../../../common';
import { connect } from '../../../direct';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import type { Scope } from '../../../scope/scope.instance';

const FilterToolsHook = FlowHooksOf('tools:filter');

const seen: Record<string, string[]> = {};

/** Takes out the tools tagged `beta`, and records the tools it was given. */
@Plugin({ name: 'no-beta' })
class NoBetaPlugin extends DynamicPlugin<{ label: string }> {
  constructor(readonly options: { label: string }) {
    super();
  }

  @FilterToolsHook.Did('filterTools')
  dropBeta(ctx: FlowCtxOf<'tools:filter'>) {
    const { tools } = ctx.state.required;
    seen[this.options.label] = tools.map((tool) => tool.name);
    ctx.state.set(
      'tools',
      tools.filter((tool) => !tool.metadata.tags?.includes('beta')),
    );
  }
}

function toolNamed(name: string, options: { enabled?: boolean; tags?: string[] } = {}) {
  @Tool({ name, description: `Runs ${name}`, inputSchema: {}, ...options })
  class NamedTool extends ToolContext {
    async execute() {
      return { ran: name };
    }
  }
  return NamedTool;
}

const billingTools = [
  toolNamed('charge'),
  toolNamed('refund', { tags: ['beta'] }),
  toolNamed('retired', { enabled: false }),
];
const opsTools = [toolNamed('restart'), toolNamed('migrate', { tags: ['beta'] })];

function configOf(plugins: { billing?: string; server?: string }): FrontMcpConfigInput {
  const noBeta = (label?: string) => (label ? [NoBetaPlugin.init({ label })] : []);

  @Skill({
    name: 'close-month',
    description: 'Closes the month',
    instructions: 'Charge, then refund.',
    tools: ['charge', 'refund', 'retired'],
  })
  class CloseMonthSkill extends SkillContext {}

  @App({
    id: 'billing',
    name: 'Billing',
    tools: billingTools,
    skills: [CloseMonthSkill],
    plugins: noBeta(plugins.billing),
  })
  class BillingApp {}

  @App({ id: 'ops', name: 'Ops', tools: opsTools })
  class OpsApp {}

  return {
    info: { name: 'tools-filter-flow', version: '1.0.0' },
    apps: [BillingApp, OpsApp],
    plugins: noBeta(plugins.server),
    logging: { level: LogLevel.Off },
    skillsConfig: { enabled: true },
  };
}

async function namesKept(config: FrontMcpConfigInput): Promise<string[]> {
  const instance = await FrontMcpInstance.createForGraph(config);
  const [scope] = instance.getScopes() as Scope[];
  try {
    const { tools } = await scope.runFlowForOutput('tools:filter', { tools: scope.tools.getTools(true) });
    return tools.map((tool) => tool.name).sort();
  } finally {
    await scope.dispose();
  }
}

describe('tools:filter', () => {
  it('keeps the tools that are on: their own `enabled`, and the one the server maps them to', async () => {
    expect(await namesKept(configOf({}))).toEqual(['charge', 'migrate', 'refund', 'restart']);
    expect(
      await namesKept({ ...configOf({}), enabled: ({ name }) => (name === 'restart' ? false : undefined) }),
    ).toEqual(['charge', 'migrate', 'refund']);
  });

  it("runs an app's hook on that app's tools, and a server's on every tool", async () => {
    expect(await namesKept(configOf({ billing: 'billing' }))).toEqual(['charge', 'migrate', 'restart']);
    expect(seen['billing']?.sort()).toEqual(['charge', 'refund']);

    expect(await namesKept(configOf({ server: 'server' }))).toEqual(['charge', 'restart']);
    expect(seen['server']?.sort()).toEqual(['charge', 'migrate', 'refund', 'restart']);
  });

  it('keeps for an anonymous caller the tools `publicAccess` lists', async () => {
    const publicAccess = { tools: ['charge', 'restart', 'retired'] };

    expect(await namesKept({ ...configOf({}), auth: { mode: 'public', publicAccess } })).toEqual(['charge', 'restart']);
  });

  it('a skill found by a search says which of its tools are available, as `frontmcp/skills/load` does', async () => {
    const client = await connect(configOf({ billing: 'billing' }));
    try {
      const { skills } = await client.searchSkills('close the month');

      expect(skills[0]?.tools).toEqual([
        { name: 'charge', available: true },
        { name: 'refund', available: false },
        { name: 'retired', available: false },
      ]);
    } finally {
      await client.close();
    }
  });

  it('a tool one skill of a search does not have is not available to it, though another skill found has it', async () => {
    const instance = await FrontMcpInstance.createForGraph(configOf({}));
    const [scope] = instance.getScopes() as Scope[];
    const [found] = await scope.skills.search('close the month');
    const without = { ...found, metadata: { ...found.metadata, id: 'open-month', name: 'open-month' } };
    // A skill provider of the host says for each skill which tools it has
    jest
      .spyOn(scope.skills, 'search')
      .mockResolvedValue([found, { ...without, availableTools: ['refund'], missingTools: ['charge', 'retired'] }]);
    try {
      const { skills } = await scope.runFlowForOutput('skills:search', {
        request: { method: 'frontmcp/skills/search', params: { query: 'month' } },
        ctx: {},
      });

      const availableIn = (name: string) =>
        skills.find((skill) => skill.name === name)?.tools.filter((tool) => tool.available);
      expect(availableIn('close-month')).toEqual([
        { name: 'charge', available: true },
        { name: 'refund', available: true },
      ]);
      expect(availableIn('open-month')).toEqual([{ name: 'refund', available: true }]);
    } finally {
      await scope.dispose();
    }
  });

  it('a loaded skill reports the tools a hook takes out as missing', async () => {
    const client = await connect(configOf({ billing: 'billing' }));
    try {
      const { skills } = await client.loadSkills(['close-month']);

      expect(skills[0]?.availableTools).toEqual(['charge']);
      expect([...(skills[0]?.missingTools ?? [])].sort()).toEqual(['refund', 'retired']);
    } finally {
      await client.close();
    }
  });

  it('so do GET /skills/{id} and /llm_full.txt', async () => {
    const server = await createTestFetchServer(configOf({ billing: 'billing' }));
    try {
      const skill = await (await server.handler(new Request('http://localhost/skills/close-month'))).json();
      expect(skill).toMatchObject({ availableTools: ['charge'] });

      const document = await (await server.handler(new Request('http://localhost/llm_full.txt'))).text();
      expect(document).toContain('[✓] charge');
      expect(document).toContain('[✗] refund');
    } finally {
      await disposeServers([server]);
    }
  });
});
