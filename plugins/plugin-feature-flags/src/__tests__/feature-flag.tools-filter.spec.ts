/**
 * `FeatureFlagPlugin` in the `tools:filter` flow, which CodeCall and a loaded skill ask which tools are on: it judges
 * the tools as in `tools/list`, for the caller and on the answer of the plugin instance that covers the tool's app.
 */
import 'reflect-metadata';

import {
  App,
  connect,
  FrontMcpInstance,
  LogLevel,
  Skill,
  SkillContext,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type ScopeEntry,
} from '@frontmcp/sdk';

import type { FeatureFlagAdapter } from '../adapters/feature-flag-adapter.interface';
import FeatureFlagPlugin from '../feature-flag.plugin';
import type { FeatureFlagRef } from '../feature-flag.types';

function toolNamed(name: string, featureFlag?: FeatureFlagRef) {
  @Tool({ name, description: `Runs ${name}`, inputSchema: {}, ...(featureFlag !== undefined && { featureFlag }) })
  class NamedTool extends ToolContext {
    async execute() {
      return { ran: name };
    }
  }
  return NamedTool;
}

const deskTools = [toolNamed('read'), toolNamed('publish', 'beta'), toolNamed('forecast', 'planned')];

/** An adapter that turns `beta` on for the user `ada`, and does not know `planned`. */
function betaForAda(): FeatureFlagAdapter {
  return {
    initialize: async () => undefined,
    isEnabled: async () => false,
    getVariant: async () => ({ name: 'off', value: undefined, enabled: false }),
    evaluateFlags: async (keys, context) =>
      new Map(keys.filter((key) => key === 'beta').map((key) => [key, context.userId === 'ada'])),
    destroy: async () => undefined,
  };
}

async function namesKept(config: Partial<FrontMcpConfigInput>): Promise<string[]> {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'feature-flag-tools-filter', version: '1.0.0' },
    logging: { level: LogLevel.Off },
    ...config,
  } as FrontMcpConfigInput);
  const [scope] = instance.getScopes() as Array<ScopeEntry & { dispose(): Promise<void> }>;
  try {
    const { tools } = await scope.runFlowForOutput('tools:filter', { tools: scope.tools.getTools(true) });
    return tools.map((tool) => tool.name).sort();
  } finally {
    await scope.dispose();
  }
}

describe('FeatureFlagPlugin and the tools:filter flow', () => {
  it('keeps the tools without a flag and those whose flag is on', async () => {
    @App({ id: 'desk', name: 'Desk', tools: deskTools })
    class DeskApp {}
    const withFlags = (flags: Record<string, boolean>) =>
      namesKept({ apps: [DeskApp], plugins: [FeatureFlagPlugin.init({ adapter: 'static', flags })] });

    expect(await withFlags({ beta: true, planned: false })).toEqual(['publish', 'read']);
    expect(await withFlags({ beta: false, planned: true })).toEqual(['forecast', 'read']);
  });

  it("asks an app's own plugin about the app's tools, and another app's plugin about the apps without one", async () => {
    @App({
      id: 'desk',
      name: 'Desk',
      tools: deskTools,
      plugins: [FeatureFlagPlugin.init({ adapter: 'static', flags: { beta: true, planned: false } })],
    })
    class DeskApp {}
    @App({
      id: 'lab',
      name: 'Lab',
      tools: [toolNamed('mix', 'beta')],
      plugins: [FeatureFlagPlugin.init({ adapter: 'static', flags: { beta: false, stock: false } })],
    })
    class LabApp {}

    expect(await namesKept({ apps: [DeskApp, LabApp] })).toEqual(['publish', 'read']);
  });

  it('a loaded skill reports a tool whose flag is off for the caller as missing', async () => {
    @Skill({
      name: 'close-quarter',
      description: 'Closes the quarter',
      instructions: 'Read, then publish.',
      tools: ['read', 'publish', 'forecast'],
    })
    class CloseQuarterSkill extends SkillContext {}
    @App({ id: 'desk', name: 'Desk', tools: deskTools, skills: [CloseQuarterSkill] })
    class DeskApp {}
    const config = {
      info: { name: 'feature-flag-tools-filter', version: '1.0.0' },
      logging: { level: LogLevel.Off },
      apps: [DeskApp],
      plugins: [FeatureFlagPlugin.init({ adapter: 'custom', adapterInstance: betaForAda() })],
      skillsConfig: { enabled: true },
    } as FrontMcpConfigInput;

    const availableTo = async (sub: string) => {
      const client = await connect(config, { session: { id: sub, user: { sub } } });
      try {
        const { skills } = await client.loadSkills(['close-quarter']);
        return skills[0]?.availableTools;
      } finally {
        await client.close();
      }
    };

    expect(await availableTo('ada')).toEqual(['read', 'publish']);
    expect(await availableTo('grace')).toEqual(['read']);
  });
});
