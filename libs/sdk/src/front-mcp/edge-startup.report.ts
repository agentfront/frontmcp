// file: libs/sdk/src/front-mcp/edge-startup.report.ts

import { isSessionSecretConfigured } from '@frontmcp/auth/schemas';
import { isProduction } from '@frontmcp/utils';

import type { Scope } from '../scope/scope.instance';
import { warnUserContentIgnored, type FrontMcpInstance } from './front-mcp';
import { MISSING_SESSION_SECRET_WARNING, missingSessionSecretProbe } from './session-secret.check';

/**
 * Logs what `createFetchHandler()` checks at startup, for a Worker host built from `createForGraph()`: a missing
 * `MCP_SESSION_SECRET` (on `/readyz` too), state kept in memory, and an ignored `http.userContent`. It refuses nothing,
 * whatever `storage.memory` says, and leaves sessions out, which such a host keeps itself or not at all.
 */
export async function reportEdgeStartup(instance: FrontMcpInstance, entry: string): Promise<void> {
  const scopes = instance.getScopes() as Scope[];
  const { logger } = scopes[0];
  if (isProduction() && !isSessionSecretConfigured()) {
    logger.warn(MISSING_SESSION_SECRET_WARNING);
    for (const scope of scopes) scope.registerHealthProbe(missingSessionSecretProbe);
  }
  const { reportInMemoryState } = await import('../scope/memory-state.js');
  const withoutSessions = scopes.map((scope) => ({
    inMemoryState: async () => (await scope.inMemoryState()).filter(({ store }) => store !== 'sessions'),
  }));
  const memory = instance.config.storage?.memory === 'acknowledged' ? 'acknowledged' : 'warn';
  await reportInMemoryState(withoutSessions, { storage: { memory } }, logger, 'serverless');
  warnUserContentIgnored(logger, instance.config.http, entry);
}
