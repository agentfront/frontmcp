import type { AutoFix } from './auto-fix';
import { availabilityPlatformOs } from './availability-platform-os';
import { betterSqlite3Dependency } from './better-sqlite3-dependency';
import { codecallMaxSteps } from './codecall-max-steps';
import { directMcpServerScope } from './direct-mcp-server-scope';
import { esmAppNamespace } from './esm-app-namespace';
import { mockOAuthServerLenient } from './mock-oauth-server-lenient';
import { orchestratedAuthAliases } from './orchestrated-auth-aliases';
import { pluginToolNames } from './plugin-tool-names';
import { providerScopeContext } from './provider-scope-context';
import { removedSessionOptions } from './removed-session-options';
import { reopenEndedSessions } from './reopen-ended-sessions';
import { servingModeHybrid } from './serving-mode-hybrid';
import { toolHideFromDiscovery } from './tool-hide-from-discovery';
import { vercelKvToUpstash } from './vercel-kv-to-upstash';

/** Every automatic fix `frontmcp upgrade` can apply; a breaking-change entry names one by its id. */
export const AUTO_FIXES: readonly AutoFix[] = [
  mockOAuthServerLenient,
  betterSqlite3Dependency,
  directMcpServerScope,
  servingModeHybrid,
  esmAppNamespace,
  pluginToolNames,
  vercelKvToUpstash,
  removedSessionOptions,
  orchestratedAuthAliases,
  reopenEndedSessions,
  providerScopeContext,
  toolHideFromDiscovery,
  availabilityPlatformOs,
  codecallMaxSteps,
];

export function findAutoFix(id: string): AutoFix | undefined {
  return AUTO_FIXES.find((autoFix) => autoFix.id === id);
}

export { runAutoFix } from './auto-fix';
export type { AutoFix, AutoFixNote, AutoFixReport, FileStore } from './auto-fix';
export { loadTypeScript } from './typescript';
