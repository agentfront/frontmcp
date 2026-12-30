/**
 * Remembered Consent Store
 *
 * Persists a user's per-client tool-consent selection so that consent mode
 * (`auth.consent.rememberConsent`) can reuse it on a subsequent login instead
 * of re-prompting every time.
 *
 * Semantics (see {@link RememberedConsentRecord}):
 * - Keyed by `consent:{userSub}:{destination}:{clientId}` — one record per user, client and place the client's
 *   code goes to ({@link consentDestinationOf}); a user named with its issuer or tenant has
 *   `q:consent:{qualified user}:…` (see {@link consentRecordKey}).
 * - `selectedToolIds` is what the user last consented to (NOT including
 *   `excludedTools`, which are always available regardless of consent).
 * - `seenToolIds` is the full set of tool ids that were OFFERED the last time
 *   consent was collected. On a later login the consent screen is SKIPPED only
 *   when every currently-available tool id is already in `seenToolIds` (i.e. no
 *   NEW tool appeared). If a new tool appeared, the screen is re-rendered
 *   pre-filled with `selectedToolIds` so the user decides about the new one —
 *   a newly-added tool is NEVER silently granted.
 *
 * No PII is stored: only the opaque subject identifier, the client id, and tool
 * ids. The minted token's `consent.selectedTools` claim still drives call-time
 * enforcement; this store only changes which selection is collected/reused at
 * authorize time.
 *
 * Parallels {@link FederatedAuthSessionStore}: an {@link InMemoryConsentStore}
 * for the default (memory) path and a `StorageConsentStore` (adapter-backed) for
 * Redis/SQLite, swapped in when a persistent token-storage backend is
 * configured.
 */

import { isLoopbackRedirectUri } from '../utils/redirect-uri.utils';
import {
  isQualifiedUser,
  isSameOwner,
  qualifiedUser,
  userStoreKeyPart,
  type UserStoreOwner,
} from '../utils/user-store-owner';
import { credentialUserOwner } from '../vault/auth-providers.vault';

/**
 * A remembered consent selection of a user for a client and the place its code goes to.
 */
export interface RememberedConsentRecord {
  /** Opaque subject identifier of the consenting user. */
  userSub: string;
  /** The subject with its issuer (`QualifiedUser.qualified`), for a user named with its issuer; else absent. */
  userQualified?: string;
  /** OAuth client id the consent was granted to. */
  clientId: string;
  /** Where the client's code went when the user was asked ({@link consentDestinationOf}). */
  destination?: string;
  /**
   * Tool ids the user last consented to. Does NOT include `excludedTools`
   * (those are always available and are merged in at mint time).
   */
  selectedToolIds: string[];
  /**
   * Full set of tool ids that were OFFERED when consent was last collected.
   * Used to detect newly-added tools (available ids not in this set) so the
   * screen is re-shown rather than silently granting a new tool.
   */
  seenToolIds: string[];
  /** Last-updated timestamp (epoch ms). */
  updatedAt: number;
}

/**
 * Store interface for remembered consent selections.
 */
export interface ConsentStore {
  /** Get the remembered consent record for a user, client and destination, or null. */
  get(user: UserStoreOwner, clientId: string, destination?: string): Promise<RememberedConsentRecord | null>;

  /** Persist (insert or overwrite) a remembered consent record. */
  set(record: RememberedConsentRecord): Promise<void>;

  /** Delete the remembered consent record for a user, client and destination. */
  delete(user: UserStoreOwner, clientId: string, destination?: string): Promise<void>;
}

/**
 * Build the storage key for a remembered consent record.
 *
 * Shared by both store implementations so the in-memory and adapter-backed
 * variants can never drift on key shape. A record with a destination has a
 * prefix of its own, so no client ID reads as one. `%` and `:` in the user are
 * escaped, and in the destination, so the first `:` after each always ends it. A user
 * named with its issuer gets `q:consent:` instead (`userStoreKeyPart`), which no
 * bare subject's key starts with.
 */
export function consentRecordKey(user: UserStoreOwner, clientId: string, destination?: string): string {
  if (destination === undefined) return `${userStoreKeyPart(user, 'consent:', escapeKeyPart)}:${clientId}`;
  return `${userStoreKeyPart(user, 'consent-to:', escapeKeyPart)}:${escapeKeyPart(destination)}:${clientId}`;
}

/** Where a client's code goes, as remembered consent tells it: the redirect URI's scheme and host, or `loopback`. */
export function consentDestinationOf(redirectUri: string): string {
  if (isLoopbackRedirectUri(redirectUri)) return 'loopback';
  try {
    const { protocol, host } = new URL(redirectUri);
    return `${protocol}//${host}`;
  } catch {
    return redirectUri;
  }
}

/** The owner of remembered consent and approvals: the subject, with its tenant and with another issuer than the own. */
export function rememberedConsentUser({
  sub,
  subjectIssuer,
  ownIssuer,
  tenantId,
}: {
  sub: string;
  subjectIssuer?: string;
  ownIssuer?: string;
  tenantId?: string;
}): UserStoreOwner {
  const issuer = subjectIssuer === ownIssuer ? undefined : subjectIssuer;
  return credentialUserOwner({ sub, issuer, tenantId, principalIssuer: issuer });
}

/** The user a remembered record belongs to: its subject, qualified when the record names it with its issuer. */
export function consentRecordOwner(record: Pick<RememberedConsentRecord, 'userSub' | 'userQualified'>): UserStoreOwner {
  return record.userQualified === undefined ? record.userSub : qualifiedUser(record.userSub, record.userQualified);
}

/** The fields of a remembered record that name `user`. */
export function consentRecordUser(user: UserStoreOwner): Pick<RememberedConsentRecord, 'userSub' | 'userQualified'> {
  return isQualifiedUser(user) ? { userSub: user.sub, userQualified: user.qualified } : { userSub: user };
}

/** Whether `record` was remembered for exactly `user` and `clientId`, and for `destination` when one is given. */
export function isConsentRecordOf(
  record: RememberedConsentRecord,
  user: UserStoreOwner,
  clientId: string,
  destination?: string,
): boolean {
  const isForDestination = destination === undefined || record.destination === destination;
  return record.clientId === clientId && isForDestination && isSameOwner(consentRecordOwner(record), user);
}

function escapeKeyPart(value: string): string {
  return value.replace(/%/g, '%25').replace(/:/g, '%3A');
}

/**
 * In-Memory Remembered Consent Store.
 *
 * Default (memory) implementation; the remembered selection is lost on restart,
 * matching the rest of the in-memory auth stores. Use a persistent backend
 * (Redis/SQLite via `tokenStorage`) to survive restarts.
 */
export class InMemoryConsentStore implements ConsentStore {
  private readonly records = new Map<string, RememberedConsentRecord>();

  async get(user: UserStoreOwner, clientId: string, destination?: string): Promise<RememberedConsentRecord | null> {
    const record = this.records.get(consentRecordKey(user, clientId, destination));
    if (!record || !isConsentRecordOf(record, user, clientId, destination)) return null;
    // Return a defensive copy so callers cannot mutate the stored record.
    return { ...record, selectedToolIds: [...record.selectedToolIds], seenToolIds: [...record.seenToolIds] };
  }

  async set(record: RememberedConsentRecord): Promise<void> {
    // Defensive copy (including the arrays) so later mutation of the caller's
    // record cannot corrupt the stored selection.
    this.records.set(consentRecordKey(consentRecordOwner(record), record.clientId, record.destination), {
      ...record,
      selectedToolIds: [...record.selectedToolIds],
      seenToolIds: [...record.seenToolIds],
    });
  }

  async delete(user: UserStoreOwner, clientId: string, destination?: string): Promise<void> {
    this.records.delete(consentRecordKey(user, clientId, destination));
  }

  /** Number of remembered records (for testing/monitoring). */
  get size(): number {
    return this.records.size;
  }

  /** Clear all remembered records (for testing). */
  clear(): void {
    this.records.clear();
  }
}
