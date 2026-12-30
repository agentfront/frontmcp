// file: libs/sdk/src/skill/read-skill/register-read-skill.ts

import type { ScopeEntry } from '../../common';
import type HookRegistry from '../../hooks/hook.registry';
import { normalizeHooksFromCls } from '../../hooks/hooks.utils';
import type ProviderRegistry from '../../provider/provider.registry';
import { ToolInstance } from '../../tool/tool.instance';
import type ToolRegistry from '../../tool/tool.registry';
import { normalizeTool } from '../../tool/tool.utils';
import type SkillRegistry from '../skill.registry';
import { ReadSkillListingHooks } from './read-skill.listing';
import { assertReadSkillNameIsFree } from './read-skill.name';
import { ReadSkillTool } from './read-skill.tool';

/** Register the `read_skill` tool (`skillsConfig.tool`), and announce the tool list when the skills change. */
export async function registerReadSkillTool(options: {
  scope: ScopeEntry;
  toolRegistry: ToolRegistry;
  hookRegistry: HookRegistry;
  skillRegistry: SkillRegistry;
  providers: ProviderRegistry;
}): Promise<void> {
  const { scope, toolRegistry, hookRegistry, skillRegistry, providers } = options;
  assertReadSkillNameIsFree(toolRegistry.getTools(true));
  await hookRegistry.registerHooks(false, ...normalizeHooksFromCls(new ReadSkillListingHooks(scope)));
  const tool = new ToolInstance(normalizeTool(ReadSkillTool), providers, {
    kind: 'scope',
    id: '_system',
    ref: ReadSkillTool,
  });
  await tool.ready;
  toolRegistry.registerToolInstance(tool);
  // The tool's description names the skills, so a change of theirs changes the tool list
  scope.onDispose(skillRegistry.subscribe({ immediate: false }, () => toolRegistry.notifyListChanged()));
}
