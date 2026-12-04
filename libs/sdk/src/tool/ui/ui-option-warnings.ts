import { validateCSPDomain } from '@frontmcp/uipack/shell';

import { HYBRID_REMOVED_URL, LEGACY_HYBRID_SERVING_MODE } from '../../common/metadata/ui-serving-mode';

/**
 * The warning for a removed `'hybrid'` (BC2-043), logged once per tool that sets it and once per
 * server or app default, at startup.
 */
const HYBRID_REMOVED =
  "`ui.servingMode: 'hybrid'` was removed in FrontMCP 2.0 and is served as 'static': every UI-capable " +
  "client gets the widget from its `ui://` resource, and results no longer carry `_meta['ui/component']`. " +
  `Set \`servingMode: 'static'\` (\`frontmcp upgrade\` does it). See BC2-043: ${HYBRID_REMOVED_URL}`;

/** Describe the parts of a tool's `ui` config that have no effect, one message per problem. */
export function describeIgnoredUiOptions(toolName: string, ui: Record<string, unknown> | undefined): string[] {
  if (!ui) return [];
  const messages: string[] = [];

  messages.push(...describeInvalidCspOrigins(toolName, ui['csp']));

  if (ui['servingMode'] === LEGACY_HYBRID_SERVING_MODE) {
    messages.push(`Tool "${toolName}": ${HYBRID_REMOVED}`);
  }

  return messages;
}

/**
 * Describe a server or app `ui.servingMode` default (#720) that is no longer a serving mode, once
 * for every tool that inherits it rather than once per tool.
 *
 * @param owner - Where the default is set, e.g. "`@FrontMcp({ ui })`"
 * @param mode - The default, if set
 */
export function describeServingModeDefault(owner: string, mode: string | undefined): string[] {
  if (mode === LEGACY_HYBRID_SERVING_MODE) return [`${owner}: ${HYBRID_REMOVED}`];
  return [];
}

/**
 * The `ui.csp` origins the widget page's Content-Security-Policy cannot list, one message per
 * origin. They are left out of the policy FrontMCP writes into the page; the resource `_meta`
 * still carries them as written, for the host to judge.
 */
function describeInvalidCspOrigins(toolName: string, csp: unknown): string[] {
  if (!csp || typeof csp !== 'object') return [];
  const messages: string[] = [];
  for (const key of ['connectDomains', 'resourceDomains'] as const) {
    const domains = (csp as Record<string, unknown>)[key];
    if (!Array.isArray(domains)) continue;
    for (const domain of domains) {
      if (typeof domain === 'string' && validateCSPDomain(domain)) continue;
      messages.push(
        `Tool "${toolName}": \`ui.csp.${key}\` origin ${JSON.stringify(domain)} is not an https:// or wss:// origin ` +
          `(or http:// / ws:// on localhost), so the widget page's Content-Security-Policy leaves it out.`,
      );
    }
  }
  return messages;
}
