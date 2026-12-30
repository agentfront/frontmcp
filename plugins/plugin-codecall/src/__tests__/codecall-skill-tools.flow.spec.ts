/**
 * `codecall.searchSkills` and `codecall.searchKnowledge` are there for a client only when the server serves skills, as
 * the SDK's own `skills/search`. On any other server they could only answer that nothing was found.
 */
import 'reflect-metadata';

import {
  App,
  connect,
  DynamicPlugin,
  ExternalSkillProviderBase,
  LogLevel,
  Plugin,
  skill,
  Tool,
  ToolContext,
  type DirectClient,
  type SkillContent,
  type SkillSearchResult,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';

const SKILL_TOOLS = ['codecall.searchKnowledge', 'codecall.searchSkills'];
const REFUND_POLICY: SkillContent = {
  id: 'refund-policy',
  name: 'refund-policy',
  description: 'When a refund is allowed',
  instructions: 'Within 30 days.',
  tools: [],
};

@Tool({ name: 'orders:list', description: 'List the orders', inputSchema: {} })
class ListOrdersTool extends ToolContext {
  async execute() {
    return { orders: [] };
  }
}

@Plugin({ name: 'skill-bundles', dynamicSkills: true })
class SkillsAtRuntimePlugin extends DynamicPlugin<object> {}

class SkillStore extends ExternalSkillProviderBase {
  protected async fetchSkill(): Promise<SkillContent> {
    return REFUND_POLICY;
  }
  protected async fetchSkills(): Promise<SkillContent[]> {
    return [REFUND_POLICY];
  }
  protected async searchExternal(): Promise<SkillSearchResult[]> {
    return [];
  }
  protected async upsertSkill(): Promise<void> {
    return undefined;
  }
  protected async deleteSkill(): Promise<void> {
    return undefined;
  }
  protected async countExternal(): Promise<number> {
    return 1;
  }
  protected async existsExternal(): Promise<boolean> {
    return true;
  }
}

interface ShopOptions {
  skills?: ReturnType<typeof skill>[];
  plugins?: unknown[];
  externalProvider?: ExternalSkillProviderBase;
  codeCall?: Parameters<typeof CodeCallPlugin.init>[0];
}

describe('the skill tools of CodeCall', () => {
  let client: DirectClient | undefined;

  afterEach(async () => {
    await client?.close();
    client = undefined;
  });

  async function open({ skills, plugins = [], externalProvider, codeCall = {} }: ShopOptions = {}) {
    @App({
      id: 'shop',
      name: 'Shop',
      tools: [ListOrdersTool],
      skills,
      plugins: [CodeCallPlugin.init(codeCall), ...plugins] as never,
    })
    class ShopApp {}

    client = await connect({
      info: { name: 'shop', version: '1.0.0' },
      apps: [ShopApp],
      ...(externalProvider && { skillsConfig: { externalProvider } }),
      logging: { level: LogLevel.Off },
    } as Parameters<typeof connect>[0]);
    return client;
  }

  async function listedSkillTools(options?: ShopOptions): Promise<string[]> {
    const tools = (await (await open(options)).listTools()) as Array<{ name: string }>;
    const names = tools.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(['codecall.search', 'codecall.describe', 'codecall.execute']));
    return names.filter((name) => SKILL_TOOLS.includes(name)).sort();
  }

  it.each(['codecall_only', 'codecall_opt_in', 'metadata_driven'] as const)(
    'are not listed without skills (%s)',
    async (mode) => {
      expect(await listedSkillTools({ codeCall: { mode } })).toEqual([]);
    },
  );

  it.each([undefined, ['another-app']])(
    'are refused by name without skills, as an unknown tool (appIds: %j)',
    async (appIds) => {
      const shop = await open({ codeCall: { mode: 'codecall_only', ...(appIds && { appIds }) } });

      for (const name of SKILL_TOOLS) {
        await expect(shop.callTool(name, { queries: ['refund'] })).rejects.toThrow(`Tool "${name}" not found`);
      }
    },
  );

  it('are listed with one skill, and find it', async () => {
    const skills = [
      skill({ name: 'refund-policy', description: REFUND_POLICY.description, instructions: 'Within 30 days.' }),
    ];
    expect(await listedSkillTools({ skills })).toEqual(SKILL_TOOLS);

    const found = await client?.callTool('codecall.searchKnowledge', { queries: ['refund'], minRelevanceScore: 0 });
    expect(JSON.stringify(found)).toContain('refund-policy');
  });

  it('are listed from the start with a plugin that registers skills at runtime', async () => {
    expect(await listedSkillTools({ plugins: [SkillsAtRuntimePlugin] })).toEqual(SKILL_TOOLS);
  });

  it('are listed with an external store the server only reads', async () => {
    expect(await listedSkillTools({ externalProvider: new SkillStore({ mode: 'read-only' } as never) })).toEqual(
      SKILL_TOOLS,
    );
  });
});
