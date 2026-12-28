import type { FileSource, FileSourceBuild } from '@frontmcp/uipack';

import { type FrontMcpConfigInput } from '../common';
import { joinInstance } from '../direct/connect';
import { type ConfigOrServerClass } from '../front-mcp/front-mcp';
import { type Scope } from '../scope/scope.instance';
import { BUILT_ONCE_SERVING_MODES, toolServingMode } from '../tool/ui/serving-mode-default';
import { entriesOf } from './build-server-manifest';
import { bundledWidgetKey } from './bundled-files';

/** A tool's `{ file }` widget, and each way its page is built, with the key a bundle holds that build under. */
export interface ServerWidget {
  tool: string;
  source: FileSource;
  builds: Array<FileSourceBuild & { key: string }>;
}

export interface ServerFiles {
  widgets: ServerWidget[];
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

/** @internal The files a server names. */
export async function listServerFiles(config: ConfigOrServerClass, root: string): Promise<ServerFiles> {
  const { instancePromise, release } = joinInstance(config as FrontMcpConfigInput, 'manifest');
  try {
    const scopes = (await instancePromise).getScopes() as Scope[];
    return { widgets: scopes.flatMap((scope) => widgetsOf(scope, root)) };
  } finally {
    await release().catch(() => undefined);
  }
}
