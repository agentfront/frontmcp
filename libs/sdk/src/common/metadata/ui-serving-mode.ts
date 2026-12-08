// file: libs/sdk/src/common/metadata/ui-serving-mode.ts
import { internalZ as z } from '@frontmcp/lazy-zod';
import type { WidgetServingMode } from '@frontmcp/uipack/types';

/**
 * Every value a tool's `ui.servingMode` takes. The server-wide default
 * (`@FrontMcp({ ui: { servingMode } })`) and the app default (`@App({ ui: { servingMode } })`) accept
 * the same values (#720).
 */
export const WIDGET_SERVING_MODES = [
  'auto',
  'inline',
  'static',
  'direct-url',
  'custom-url',
] as const satisfies readonly WidgetServingMode[];

/**
 * The serving mode removed in 2.0 (BC2-043). It only added a code-free `_meta['ui/component']`
 * reference to the `'static'` widget, so a config that still says it (JavaScript, JSON, or a cast
 * past the type) is served as `'static'`, with a startup warning.
 */
export const LEGACY_HYBRID_SERVING_MODE = 'hybrid';

/** The entry of BREAKING_CHANGES.v2.md that the `'hybrid'` warning points to. */
export const HYBRID_REMOVED_URL =
  'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-043-servingmode-hybrid-is-removed';

/**
 * Validates a server or app `ui.servingMode` default. It also accepts the removed `'hybrid'`, so a
 * config written for 1.x doesn't fail validation: the value is kept, startup warns about it, and
 * {@link normalizeWidgetServingMode} serves it as `'static'`. The type stays the 2.0 one.
 */
export const widgetServingModeSchema = z.enum([
  ...WIDGET_SERVING_MODES,
  LEGACY_HYBRID_SERVING_MODE,
]) as unknown as z.ZodType<WidgetServingMode>;

/** The serving mode used when neither the tool, its app nor the server sets one. */
export const DEFAULT_WIDGET_SERVING_MODE: WidgetServingMode = 'auto';

/**
 * A configured serving mode with the removed `'hybrid'` read as `'static'` (BC2-043). Other values
 * pass through as they are.
 *
 * @param mode - A `ui.servingMode` as configured (unvalidated for a tool: its `ui` is a loose object)
 */
export function normalizeWidgetServingMode(mode: string | undefined): WidgetServingMode | undefined {
  return mode === LEGACY_HYBRID_SERVING_MODE ? 'static' : (mode as WidgetServingMode | undefined);
}

/**
 * The serving mode a tool's widget uses: the tool's own `ui.servingMode`, else its app's
 * `@App({ ui: { servingMode } })`, else the server's `@FrontMcp({ ui: { servingMode } })`, else
 * `'auto'`. The tool's own setting always wins. A removed `'hybrid'` at any level is `'static'`.
 *
 * @param toolMode - The tool's `ui.servingMode` (unvalidated: a tool's `ui` is a loose object)
 * @param appMode - Its app's default
 * @param serverMode - The server's default
 * @returns The mode to serve the widget with
 */
export function resolveWidgetServingMode(
  toolMode: WidgetServingMode | undefined,
  appMode?: WidgetServingMode,
  serverMode?: WidgetServingMode,
): WidgetServingMode {
  return (
    normalizeWidgetServingMode(toolMode) ??
    normalizeWidgetServingMode(appMode) ??
    normalizeWidgetServingMode(serverMode) ??
    DEFAULT_WIDGET_SERVING_MODE
  );
}
