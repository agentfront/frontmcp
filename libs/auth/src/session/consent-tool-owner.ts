import { NAMESPACED_NAME_SEPARATOR } from '@frontmcp/utils';

import type { AuthorizationVaultEntry } from './authorization-vault';

type AppIdsSource = Pick<
  AuthorizationVaultEntry,
  'appCredentials' | 'authorizedAppIds' | 'skippedAppIds' | 'pendingAuths'
>;

/** The app ids a vault entry knows: those of its credentials, and its authorized, skipped and pending apps. */
export function knownAppIdsOf(entry: AppIdsSource): string[] {
  return [
    ...Object.values(entry.appCredentials ?? {}).map((credential) => credential.appId),
    ...(entry.authorizedAppIds ?? []),
    ...(entry.skippedAppIds ?? []),
    ...(entry.pendingAuths ?? []).map((pending) => pending.appId),
  ];
}

/**
 * Whether a consented tool id is one of `appId`'s: `app.tool`, or `app:tool` in a consent stored before 2.0, which is
 * read until 3.0 so stored consents survive the upgrade (BC2-045). An app id may hold a dot, so a tool id that starts
 * with a longer app id the entry knows (`billing.eu.charge`, beside the apps `billing` and `billing.eu`) is that app's.
 */
export function isConsentedToolOfApp(toolId: string, appId: string, knownAppIds: readonly string[]): boolean {
  if (!startsWithApp(toolId, appId)) return false;
  return !knownAppIds.some((other) => other.length > appId.length && startsWithApp(toolId, other));
}

function startsWithApp(toolId: string, appId: string): boolean {
  // TODO(3.0): drop the 1.x `:` form
  return toolId.startsWith(`${appId}${NAMESPACED_NAME_SEPARATOR}`) || toolId.startsWith(`${appId}:`);
}
