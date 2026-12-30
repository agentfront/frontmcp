/**
 * The items of `auth.extras` on the pending authorization, where every instance of the server finds them.
 */
import { openPendingItems, sealPendingItems, type PendingAuthorizationRecord } from '@frontmcp/auth';

import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';
import { type AuthUiRegistry } from './auth-ui.registry';

/** The items added so far during a pending authorization, on whichever instance they were added. */
export function addedItemsOf(
  authUi: AuthUiRegistry,
  localAuth: Pick<LocalPrimaryAuth, 'secret'>,
  record: Pick<PendingAuthorizationRecord, 'id' | 'authUiItems'>,
): Record<string, unknown[]> {
  const kept = record.authUiItems && openPendingItems(localAuth.secret, record.id, record.authUiItems);
  if (kept) authUi.restoreItems(record.id, kept);
  return authUi.getAddedItems(record.id);
}

/** Keep the items added so far on the pending authorization. */
export async function keepAddedItems(
  authUi: AuthUiRegistry,
  localAuth: Pick<LocalPrimaryAuth, 'secret' | 'authorizationStore'>,
  pendingAuthId: string,
): Promise<void> {
  const record = await localAuth.authorizationStore.getPendingAuthorization(pendingAuthId);
  if (!record) return;
  record.authUiItems = sealPendingItems(localAuth.secret, record.id, authUi.getAddedItems(record.id));
  await localAuth.authorizationStore.storePendingAuthorization(record);
}
