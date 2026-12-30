import { type ConsentStore, type RememberedConsentRecord, type UserStoreOwner } from '@frontmcp/auth';

/**
 * The consent `store` remembers for a user, client and destination; null for one given for another destination, which a
 * `ConsentStore` written before 1.15.14 can answer. A record that names no destination counts, as it did before.
 */
export async function rememberedConsentOf(
  store: ConsentStore,
  user: UserStoreOwner,
  clientId: string,
  destination: string,
): Promise<RememberedConsentRecord | null> {
  const record = await store.get(user, clientId, destination);
  const isForAnother = record?.destination !== undefined && record.destination !== destination;
  return isForAnother ? null : record;
}
