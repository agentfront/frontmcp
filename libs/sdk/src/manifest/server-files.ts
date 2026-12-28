import { type AuthUiMap } from '@frontmcp/auth';
import type { FileSource, FileSourceBuild } from '@frontmcp/uipack';
import { sep } from '@frontmcp/utils';

import { isUrlInstructions, type FrontMcpConfigInput } from '../common';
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

/** A `{ file }` widget or `auth.ui` page, and each way it is built, with the key a bundle holds that build under. */
export interface ServerWidget {
  /** The tool or page that names it. */
  namedBy: string;
  source: FileSource;
  builds: Array<FileSourceBuild & { key: string }>;
}

/** A skill that was read whole, as clients read it: the files it lists and does not serve, or why it did not load. */
export interface ServerSkill {
  skill: string;
  notServed: string[];
  error?: string;
  /** The URL its text comes from, when it did not answer with it: nothing of the skill was read. */
  unreachableUrl?: string;
}

export interface ServerFiles {
  widgets: ServerWidget[];
  skills: ServerSkill[];
}

/** `C:\root\a.tsx`, as Node's functions on Windows give a path below `/root`, as the Worker asks for it: `/root/a.tsx`. */
export function pathInWorker(file: string, isWindows = sep === '\\'): string {
  return isWindows ? file.replace(/^[A-Za-z]:(?=[\\/])/, '').replace(/\\/g, '/') : file;
}

function buildOf(root: string, source: FileSource, build: FileSourceBuild): FileSourceBuild & { key: string } {
  return { ...build, key: bundledWidgetKey(root, { ...source, file: pathInWorker(source.file) }, build) };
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
    const builds = (ui?.resourceMode ? [ui.resourceMode] : unsetModes).map((resourceMode) =>
      buildOf(root, source, { inlineReact: resourceMode === 'inline', hydrate, transformOnly: false }),
    );
    widgets.push({ namedBy: `tool "${tool.fullName}"`, source, builds });
  }
  return widgets;
}

/** A server that boots only to be read serves no sign-in, so its pages come from its settings. */
async function authPagesOf(scope: Scope, root: string): Promise<ServerWidget[]> {
  const { auth, __sourceDir: sourceDir = process.cwd() } = scope.metadata;
  const { AuthUiRegistry } = await import('../auth/auth-ui/index.js');
  const registry = new AuthUiRegistry();
  registry.registerAuthUiMap((auth as { ui?: AuthUiMap } | undefined)?.ui, sourceDir);
  return registry.slotSources().map(({ slot, source }) => ({
    namedBy: `auth.ui page "${slot}"`,
    source,
    builds: [buildOf(root, source, { inlineReact: false, hydrate: false, transformOnly: true })],
  }));
}

/** Reads every file `resources/read` serves of a skill, with the code that serves it. */
async function readSkill(scope: Scope, skill: SkillInstance): Promise<ServerSkill> {
  const notServed: string[] = [];
  const { instructions } = skill.metadata;
  try {
    if (isUrlInstructions(instructions) && !skill.loadsOwnContent()) await skill.loadInstructions();
  } catch {
    const { origin, pathname } = new URL((instructions as { url: string }).url);
    return { skill: skill.fullName, notServed, unreachableUrl: `${origin}${pathname}` };
  }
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

/** @internal The files a server names. With `onSkill`, each skill is read whole after it, for a reader that records its files. */
export async function listServerFiles(
  config: ConfigOrServerClass,
  root: string,
  onSkill?: (skill: string) => void,
): Promise<ServerFiles> {
  const { instancePromise, release } = joinInstance(config as FrontMcpConfigInput, 'manifest');
  try {
    const scopes = (await instancePromise).getScopes() as Scope[];
    const skills: ServerSkill[] = [];
    for (const scope of onSkill ? scopes : []) {
      for (const { entry: skill } of entriesOf([scope], (owner) => owner.skills)) {
        if (!(skill instanceof SkillInstance)) continue;
        onSkill?.(skill.fullName);
        skills.push(await readSkill(scope, skill));
      }
    }
    const widgets: ServerWidget[] = [];
    for (const scope of scopes) widgets.push(...widgetsOf(scope, root), ...(await authPagesOf(scope, root)));
    return { widgets, skills };
  } finally {
    await release().catch(() => undefined);
  }
}
