/**
 * Serving Mode Resolution
 *
 * Platform-aware serving mode resolution for MCP tool UI.
 *
 * @packageDocumentation
 */

/**
 * The serving mode 1.x called `'hybrid'`, removed in 2.0 (BC2-043). It only ever sent a reference
 * in `_meta['ui/component']` next to the `'static'` widget, so a config that still says it is
 * served as `'static'`.
 */
const LEGACY_HYBRID_SERVING_MODE = 'hybrid';

/**
 * Platform types recognized by the serving mode resolver.
 */
export type AdapterPlatformType =
  | 'openai'
  | 'ext-apps'
  | 'claude'
  | 'claude-code'
  | 'codex'
  | 'gemini'
  | 'generic-mcp'
  | 'unknown'
  | string;

/**
 * Input for serving mode resolution.
 */
export interface ResolveServingModeOptions {
  /** The configured serving mode from the tool's UI config */
  configuredMode: string;
  /** The detected platform type */
  platformType: AdapterPlatformType;
}

/**
 * Result of serving mode resolution.
 */
export interface ServingModeResult {
  /** The original configured mode */
  mode: string;
  /** Whether the platform supports UI rendering */
  supportsUI: boolean;
  /** The effective serving mode to use, or null if UI not supported */
  effectiveMode: string | null;
  /** Whether to include structuredContent in the tool response */
  useStructuredContent: boolean;
  /** Reason for the decision (for logging) */
  reason?: string;
}

/**
 * Resolve the effective serving mode based on platform capabilities.
 *
 * - Gemini: No UI support
 * - OpenAI: UI supported; `'auto'` is `'static'`, so a result carries no page: the OpenAI Apps SDK
 *   renders the widget from its `ui://` resource and never reads `_meta['ui/html']`, and a widget's
 *   own call through `window.openai.callTool()` cannot be told from the model's
 * - ext-apps, claude, generic-mcp, unknown: UI supported, `'auto'` is `'inline'`
 * - `'hybrid'` (removed in 2.0, BC2-043) is served as `'static'` on every platform
 * - OpenAI/ext-apps/generic-mcp/codex/unknown: include structuredContent
 */
export function resolveServingMode(options: ResolveServingModeOptions): ServingModeResult {
  const { configuredMode, platformType } = options;

  // Gemini does not support MCP UI
  if (platformType === 'gemini') {
    return {
      mode: configuredMode,
      supportsUI: false,
      effectiveMode: null,
      useStructuredContent: false,
      reason: 'Gemini does not support MCP Apps UI',
    };
  }

  // Determine effective mode. 'hybrid' was removed in 2.0 (BC2-043): a config that still says it,
  // cast past the type or written in JavaScript, is served as 'static'
  const autoMode = platformType === 'openai' ? 'static' : 'inline';
  const requestedMode = configuredMode === LEGACY_HYBRID_SERVING_MODE ? 'static' : configuredMode;
  const effectiveMode: string = requestedMode === 'auto' ? autoMode : requestedMode;

  // Determine if structuredContent should be included
  const useStructuredContent =
    platformType === 'openai' ||
    platformType === 'ext-apps' ||
    platformType === 'generic-mcp' ||
    platformType === 'codex' ||
    platformType === 'unknown';

  return {
    mode: configuredMode,
    supportsUI: true,
    effectiveMode,
    useStructuredContent,
    reason: `Platform ${platformType} supports UI, mode: ${effectiveMode}`,
  };
}
