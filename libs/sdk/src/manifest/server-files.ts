import type { FileSource, FileSourceBuild } from '@frontmcp/uipack';

import { type FrontMcpConfigInput } from '../common';
import { joinInstance } from '../direct/connect';
import { ResourceNotFoundError } from '../errors';
import { type ConfigOrServerClass } from '../front-mcp/front-mcp';
import { type Scope } from '../scope/scope.instance';
import { readSkillFileByPath, renderServedSkillMd } from '../skill/sep-2640/sep-2640.resource-helpers';
import { listSkillFilePaths } from '../skill/sep-2640/sep-2640.skill-entry';
import { SkillInstance } from '../skill/skill.instance';
import { BUILT_ONCE_SERVING_MODES, toolServingMode } from '../tool/ui/serving-mode-default';
import { entriesOf } from './build-server-manifest';
import { bundledWidgetKey } from './bundled-files';

/** A tool's `{ file }` widget, and each way its page is built, with the key a bundle holds that build under. */
export interface ServerWidget {
  tool: string;
  source: FileSource;
  builds: Array<FileSourceBuild & { key: string }>;
}

/** A skill that was read whole, as clients read it: the files it lists and does not serve, or why it did not load. */
export interface ServerSkill {
  skill: string;
  notServed: string[];
  error?: string;
}

export interface ServerFiles {
  widgets: ServerWidget[];
  skills: ServerSkill[];
}

function widgetsOf(scope: Scope, root: string): ServerWidget[] {
  const widgets: ServerWidget[] = [];
  for (const { entry: tool } of entriesOf([scope], ({ tools }) => tools)) {
    const ui = tool.metadata.ui as
      | {
          template?: unknown;
          resourceMode?: 'cdn' | 'inline';
          hydrate?: boolean;
          runtimeOptions?: { hydrate?: boolean };
        }
      | undefined;
    const source = ui?.template as FileSource | undefined;
    if (typeof source !== 'object' || typeof source?.file !== 'string' || !/\.(tsx|jsx)$/i.test(source.file)) continue;
    const servingMode = toolServingMode(tool, scope);
    if (servingMode === 'custom-url') continue;
    const hydrate = ui?.hydrate ?? ui?.runtimeOptions?.hydrate ?? false;
    const unsetModes = BUILT_ONCE_SERVING_MODES.includes(servingMode) ? ['cdn'] : ['cdn', 'inline'];
    const builds = (ui?.resourceMode ? [ui.resourceMode] : unsetModes).map((resourceMode) => {
      const build = { inlineReact: resourceMode === 'inline', hydrate };
      return { ...build, key: bundledWidgetKey(root, source, build) };
    });
    widgets.push({ tool: tool.fullName, source, builds });
  }
  return widgets;
}

/** Reads every file `resources/read` serves of a skill, with the code that serves it. */
async function readSkill(scope: Scope, skill: SkillInstance): Promise<ServerSkill> {
  const notServed: string[] = [];
  try {
    const content = await skill.load();
    await renderServedSkillMd(scope, skill, content, undefined);
    for (const path of await listSkillFilePaths(skill, content)) {
      try {
        await readSkillFileByPath(skill, path.split('/').map(encodeURIComponent).join('/'));
      } catch (error) {
        if (!(error instanceof ResourceNotFoundError)) throw error;
        notServed.push(path);
      }
    }
    return { skill: skill.fullName, notServed };
  } catch (error) {
    return { skill: skill.fullName, notServed, error: error instanceof Error ? error.message : String(error) };
  }
}

/** @internal The files a server names. Each skill is read whole after `onSkill`, for a reader that records its files. */
export async function listServerFiles(
  config: ConfigOrServerClass,
  root: string,
  onSkill: (skill: string) => void = () => undefined,
): Promise<ServerFiles> {
  const { instancePromise, release } = joinInstance(config as FrontMcpConfigInput, 'manifest');
  try {
    const scopes = (await instancePromise).getScopes() as Scope[];
    const skills: ServerSkill[] = [];
    for (const scope of scopes) {
      for (const { entry: skill } of entriesOf([scope], (owner) => owner.skills)) {
        if (!(skill instanceof SkillInstance)) continue;
        onSkill(skill.fullName);
        skills.push(await readSkill(scope, skill));
      }
    }
    return { widgets: scopes.flatMap((scope) => widgetsOf(scope, root)), skills };
  } finally {
    await release().catch(() => undefined);
  }
}
