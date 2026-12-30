// file: libs/sdk/src/tool/ui/serving-mode-default.ts

import type { EntryLineage, ScopeEntry, ToolEntry, ToolMetadata, WidgetServingMode } from '../../common';
import { normalizeWidgetServingMode, resolveWidgetServingMode } from '../../common/metadata/ui-serving-mode';
import { appOwnerIdOf } from '../../utils/lineage.utils';

/** The parts of a tool the serving-mode lookup reads. */
type ServingModeTool = Pick<ToolEntry, 'metadata' | 'owner'>;

/** What the serving-mode lookup reads from a scope: its metadata, its apps and its tools' lineage. */
export interface ServingModeScope<Tool extends ServingModeTool = ToolEntry> {
  readonly metadata: Pick<ScopeEntry['metadata'], 'ui'>;
  readonly apps: Pick<ScopeEntry['apps'], 'getApps'>;
  readonly tools: { lineageOf(entry: Tool): EntryLineage | undefined };
}

/** The serving modes whose page is built once, at startup or elsewhere, rather than for each call. */
export const BUILT_ONCE_SERVING_MODES: readonly WidgetServingMode[] = ['static', 'direct-url', 'custom-url'];

/**
 * Whether a template is rendered on the server with a call's data: a function, a component, MDX or a hydrated `{ file }`.
 * Any other `{ file }`, HTML or Markdown template is one page for every call, which gets the data from the host.
 */
function needsCallData(ui: ToolMetadata['ui']): boolean {
  const { template, uiType, mdxComponents, hydrate, runtimeOptions } = (ui ?? {}) as {
    template?: unknown;
    uiType?: string;
    mdxComponents?: unknown;
    hydrate?: boolean;
    runtimeOptions?: { hydrate?: boolean };
  };
  if (typeof template === 'string') return uiType === 'mdx' || mdxComponents !== undefined;
  if (typeof template !== 'object' || template === null) return typeof template === 'function';
  return !('file' in template) || (hydrate ?? runtimeOptions?.hydrate) === true;
}

/** `'auto'` as the mode that shows the widget in every host: `'static'`, or `'inline'` for a template that needs a call's data. */
function withoutAuto(mode: WidgetServingMode, ui: ToolMetadata['ui']): WidgetServingMode {
  if (mode !== 'auto') return mode;
  return needsCallData(ui) ? 'inline' : 'static';
}

/**
 * A serving mode narrowed by a tool's `ui.bundlingMode`: `'dynamic'` renders the page for each call
 * (`'inline'`), and `'static'` keeps a mode that builds it once or else compiles it at startup
 * (`'static'`). Unset, the mode stands.
 */
function withBundlingMode(mode: WidgetServingMode, bundlingMode: unknown): WidgetServingMode {
  if (bundlingMode === 'dynamic') return 'inline';
  if (bundlingMode === 'static') return BUILT_ONCE_SERVING_MODES.includes(mode) ? mode : 'static';
  return mode;
}

/**
 * The serving mode `tool`'s widget uses (#720): its own `ui.servingMode`, else its app's
 * `@App({ ui: { servingMode } })`, else the server's `@FrontMcp({ ui: { servingMode } })`, else
 * `'auto'`. The tool's own `ui.bundlingMode` then picks between rendering per call and building
 * once where that mode leaves it open (`'auto'`, or an inherited default), and else the template
 * does: `'inline'` when it needs a call's data, `'static'` when not. A removed `'hybrid'` at
 * any level is `'static'` (BC2-043). `tools/call` (the
 * `applyUI` stage) and the widget pre-compilation at startup both read it, so a tool is rendered
 * and served by the same mode.
 *
 * @param tool - A tool with a `ui` config
 * @param scope - The scope serving it
 * @returns The serving mode, which is never `'auto'`
 */
export function toolServingMode<Tool extends ServingModeTool>(
  tool: Tool,
  scope: ServingModeScope<Tool>,
): WidgetServingMode {
  // A removed 'hybrid' (BC2-043), cast past the type or written in JavaScript, is 'static'
  const own = normalizeWidgetServingMode(tool.metadata.ui?.servingMode);
  // A tool's own mode that disagrees with its bundlingMode is refused at startup
  if (own !== undefined && own !== 'auto') return own;
  const { ui } = tool.metadata;
  const bundlingMode = ui?.bundlingMode;
  if (own === 'auto') return withoutAuto(withBundlingMode(own, bundlingMode), ui);
  const appId = appOwnerIdOf(scope.tools.lineageOf(tool) ?? [], tool.owner);
  const app = appId === undefined ? undefined : scope.apps.getApps().find((candidate) => candidate.id === appId);
  // Remote apps have no `ui` option
  const appMode = (app?.metadata as { ui?: { servingMode?: WidgetServingMode } } | undefined)?.ui?.servingMode;
  const inherited = resolveWidgetServingMode(undefined, appMode, scope.metadata.ui?.servingMode);
  return withoutAuto(withBundlingMode(inherited, bundlingMode), ui);
}
