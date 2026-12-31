import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestFetchServer, type TestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, Skill, SkillContext, Tool, ToolContext, type ToolEntry } from '../../common';
import { runOnSurface } from '../../context/call-surface';
import { connect } from '../../direct';
import type { DirectClient } from '../../direct/client.types';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import type { Scope } from '../../scope/scope.instance';
import type ToolRegistry from '../../tool/tool.registry';
import { skillToolsEnabledFor, skillToolsForCaller } from '../skill-filter.helper';
import { formatSkillForLLMWithSchemas } from '../skill-http.utils';

/**
 * A skill names its tools, and loading it reports which of them the caller can use, with their
 * input schemas. A tool `availableWhen.surface` doesn't offer the caller (an agent-only tool, for an
 * MCP client) is one `tools/list` leaves out and `tools/call` answers as unknown, so loading a skill
 * must report it as missing too, without its schema: through `frontmcp/skills/load`, the `skills:load` flow,
 * `GET /skills/{id}` and `/llm_full.txt`.
 */

@Tool({ name: 'lookup_order', description: 'Look up an order', inputSchema: { orderId: z.string() } })
class LookupOrderTool extends ToolContext {
  async execute(_input: { orderId: string }) {
    return { ok: true };
  }
}

@Tool({
  name: 'reindex_orders',
  description: 'Rebuild the order index',
  inputSchema: { fullRebuild: z.boolean() },
  availableWhen: { surface: ['agent'] },
})
class ReindexOrdersTool extends ToolContext {
  async execute(_input: { fullRebuild: boolean }) {
    return { ok: true };
  }
}

/** For the MCP Apps page only. */
@Tool({
  name: 'confirm_order',
  description: 'Record what the person picked',
  inputSchema: { pickedOption: z.string() },
  _meta: { ui: { visibility: ['app'] } },
})
class ConfirmOrderTool extends ToolContext {
  async execute(_input: { pickedOption: string }) {
    return { ok: true };
  }
}

@Skill({ name: 'order-page', description: 'Show an order', instructions: 'Show it.', tools: ['confirm_order'] })
class OrderPageSkill extends SkillContext {}

@Skill({
  name: 'order-support',
  description: 'Handle order questions',
  instructions: 'Look the order up, then reindex if it is missing.',
  tools: [
    { name: 'lookup_order', purpose: 'Find the order' },
    { name: 'reindex_orders', purpose: 'Rebuild the index' },
  ],
})
class OrderSupportSkill extends SkillContext {}

@App({
  id: 'orders',
  name: 'Orders',
  tools: [LookupOrderTool, ReindexOrdersTool, ConfirmOrderTool],
  skills: [OrderSupportSkill, OrderPageSkill],
})
class OrdersApp {}

const serverConfig = {
  info: { name: 'skill-tools-surface', version: '1.0.0' },
  apps: [OrdersApp],
  logging: { level: LogLevel.Off },
  skillsConfig: { enabled: true },
};

/** The agent-only tool's schema, as it would appear in any rendering. */
const AGENT_ONLY_FIELD = 'fullRebuild';

/** The schema of the tool for the page only. */
const PAGE_ONLY_FIELD = 'pickedOption';

describe('loading a skill reports the tools the caller can use', () => {
  describe('frontmcp/skills/load over MCP', () => {
    let client: DirectClient;

    beforeAll(async () => {
      client = await connect(serverConfig);
    });

    afterAll(async () => {
      await client.close();
    });

    it('reports an agent-only tool as missing, without its input schema', async () => {
      const { skills } = await client.loadSkills(['order-support']);
      const [skill] = skills;

      expect({
        tools: skill.tools.map((tool) => ({ name: tool.name, available: tool.available, schema: !!tool.inputSchema })),
        availableTools: skill.availableTools,
        missingTools: skill.missingTools,
        isComplete: skill.isComplete,
      }).toEqual({
        tools: [
          { name: 'lookup_order', available: true, schema: true },
          { name: 'reindex_orders', available: false, schema: false },
        ],
        availableTools: ['lookup_order'],
        missingTools: ['reindex_orders'],
        isComplete: false,
      });
      const {
        skills: [asMarkdown],
      } = await client.loadSkills(['order-support'], { format: 'markdown' });
      expect(asMarkdown.formattedContent).not.toContain(AGENT_ONLY_FIELD);
      expect(asMarkdown.formattedContent).toContain('orderId');
    });
  });

  describe('the skills:load flow', () => {
    let scope: Scope;

    beforeAll(async () => {
      const instance = await FrontMcpInstance.createForGraph(serverConfig);
      scope = instance.getPrimaryScope() as Scope;
    });

    async function loadOn(surface: 'mcp' | 'agent', skillId = 'order-support', ctx: object = {}) {
      const output = (await runOnSurface(surface, () =>
        scope.runFlowForOutput('skills:load', {
          request: { method: 'frontmcp/skills/load', params: { skillIds: [skillId], policyMode: 'permissive' } },
          ctx,
        } as never),
      )) as { skills: Array<{ tools: Array<{ name: string; available: boolean; inputSchema?: unknown }> }> };
      return output.skills[0].tools.map((tool) => ({
        name: tool.name,
        available: tool.available,
        schema: !!tool.inputSchema,
      }));
    }

    it('reports an agent-only tool as missing to an MCP caller', async () => {
      expect(await loadOn('mcp')).toEqual([
        { name: 'lookup_order', available: true, schema: true },
        { name: 'reindex_orders', available: false, schema: false },
      ]);
    });

    it('reports it as available to an agent', async () => {
      expect(await loadOn('agent')).toEqual([
        { name: 'lookup_order', available: true, schema: true },
        { name: 'reindex_orders', available: true, schema: true },
      ]);
    });

    it('reports a tool for the MCP Apps page only as available to a client that renders pages, and to an agent', async () => {
      const mcpAppsHost = { authInfo: { sessionIdPayload: { platformType: 'ext-apps' } } };

      expect(await loadOn('mcp', 'order-page')).toEqual([{ name: 'confirm_order', available: false, schema: false }]);
      for (const loading of [loadOn('mcp', 'order-page', mcpAppsHost), loadOn('agent', 'order-page')]) {
        expect(await loading).toEqual([{ name: 'confirm_order', available: true, schema: true }]);
      }
    });
  });

  describe('the skills HTTP endpoints (the mcp surface)', () => {
    let server: TestFetchServer;

    async function get(path: string): Promise<{ status: number; body: string }> {
      const response = await server.handler(new Request(new URL(path, 'http://localhost')));
      return { status: response.status, body: await response.text() };
    }

    beforeAll(async () => {
      server = await createTestFetchServer(serverConfig);
    });

    it('reports an agent-only tool as missing from GET /skills/{id}, without its schema', async () => {
      const { status, body } = await get('/skills/order-support');
      const json = JSON.parse(body) as {
        skill: { tools: Array<{ name: string; available: boolean }> };
        availableTools: string[];
        missingTools: string[];
        isComplete: boolean;
      };

      expect(status).toBe(200);
      expect({
        tools: json.skill.tools,
        availableTools: json.availableTools,
        missingTools: json.missingTools,
        isComplete: json.isComplete,
      }).toEqual({
        tools: [
          { name: 'lookup_order', purpose: 'Find the order', available: true },
          { name: 'reindex_orders', purpose: 'Rebuild the index', available: false },
        ],
        availableTools: ['lookup_order'],
        missingTools: ['reindex_orders'],
        isComplete: false,
      });
      expect(body).not.toContain(AGENT_ONLY_FIELD);
    });

    it('leaves the agent-only tool schema out of /llm_full.txt', async () => {
      const { status, body } = await get('/llm_full.txt');

      expect(status).toBe(200);
      expect(body).toContain('orderId');
      expect(body).not.toContain(AGENT_ONLY_FIELD);
      expect(body).not.toContain(PAGE_ONLY_FIELD);
    });

    it('reports a tool for the MCP Apps page only as missing from GET /skills/{id}', async () => {
      const { body } = await get('/skills/order-page');

      expect(JSON.parse(body).missingTools).toEqual(['confirm_order']);
      expect(body).not.toContain(PAGE_ONLY_FIELD);
    });
  });
});

describe('skillToolsForCaller warning', () => {
  const tools = {
    getTools: () => [
      { name: 'orders.lookup', metadata: {} },
      { name: 'refunds.issue', metadata: { availableWhen: { surface: ['agent' as const] } } },
    ],
  };
  const loaded = (warning?: string) => ({
    skill: { name: 'refunds' },
    availableTools: ['orders.lookup', 'refunds.issue'],
    missingTools: warning?.includes('missing tools') ? ['ledger.close'] : [],
    isComplete: !warning,
    warning,
  });

  it('adds a tool the caller cannot use to the warning, as a missing tool', () => {
    const result = skillToolsForCaller(loaded(), tools, undefined, 'mcp');

    expect(result.missingTools).toEqual(['refunds.issue']);
    expect(result.warning).toBe(
      'Skill "refunds" references missing tools: refunds.issue. Some functionality may be limited.',
    );
  });

  it('extends the missing tools the warning already names', () => {
    const result = skillToolsForCaller(
      loaded(
        'Skill "refunds" references missing tools: ledger.close; hidden tools: audit.trail. Some functionality may be limited.',
      ),
      tools,
      undefined,
      'mcp',
    );

    expect(result.warning).toBe(
      'Skill "refunds" references missing tools: ledger.close, refunds.issue; hidden tools: audit.trail. Some functionality may be limited.',
    );
  });

  it('adds a missing-tools part to a warning that names only hidden tools', () => {
    const result = skillToolsForCaller(
      loaded('Skill "refunds" references hidden tools: audit.trail. Some functionality may be limited.'),
      tools,
      undefined,
      'mcp',
    );

    expect(result.warning).toBe(
      'Skill "refunds" references missing tools: refunds.issue; hidden tools: audit.trail. Some functionality may be limited.',
    );
  });

  it('leaves the warning alone for a caller that can use every tool', () => {
    const result = skillToolsForCaller(loaded(), tools, undefined, 'agent');

    expect(result.warning).toBeUndefined();
    expect(result.missingTools).toEqual([]);
  });
});

describe('a tool name two apps register', () => {
  const loaded = () => ({ skill: { name: 'reports' }, availableTools: ['report'], missingTools: [], isComplete: true });
  /** A scope whose `tools:filter` flow leaves out what is switched off. */
  const scopeWith = (tools: { getTools(): unknown[] }) =>
    ({
      tools,
      runFlowForOutput: async (_flow: string, input: { tools: ToolEntry[] }) => ({
        tools: input.tools.filter((tool) => tool.metadata.enabled !== false),
      }),
    }) as unknown as Parameters<typeof skillToolsEnabledFor>[0];

  it('is judged by its first tool, the one a call by that name reaches', async () => {
    const tools = {
      getTools: () => [
        { name: 'report', metadata: {} },
        { name: 'report', metadata: { enabled: false, availableWhen: { surface: ['agent' as const] } } },
      ],
    };

    expect(skillToolsForCaller(loaded(), tools, undefined, 'mcp').availableTools).toEqual(['report']);
    expect((await skillToolsEnabledFor(scopeWith(tools), loaded())).availableTools).toEqual(['report']);
  });

  it('is missing when its first tool is not public', () => {
    const tools = {
      getTools: () => [
        { name: 'report', metadata: { visibility: 'hidden' as const } },
        { name: 'report', metadata: {} },
      ],
    };

    expect(skillToolsForCaller(loaded(), tools, undefined, 'mcp').missingTools).toEqual(['report']);
  });

  it('is described by the schema of its first tool', () => {
    const toolWith = (field: string) => ({
      name: 'report',
      getInputJsonSchema: () => ({ type: 'object', properties: { [field]: {} } }),
    });
    const registry = { getTools: () => [toolWith('ofFirst'), toolWith('ofSecond')] } as unknown as ToolRegistry;
    const skill = { id: 'reports', name: 'reports', description: '', instructions: '', tools: [{ name: 'report' }] };

    const described = formatSkillForLLMWithSchemas(skill, ['report'], [], registry);

    expect(described).toContain('ofFirst');
    expect(described).not.toContain('ofSecond');
  });

  it('is missing when its first tool is switched off, whatever a later one says', async () => {
    const tools = {
      getTools: () => [
        { name: 'report', metadata: { enabled: false } },
        { name: 'report', metadata: {} },
      ],
    };

    expect((await skillToolsEnabledFor(scopeWith(tools), loaded())).missingTools).toEqual(['report']);
  });
});
