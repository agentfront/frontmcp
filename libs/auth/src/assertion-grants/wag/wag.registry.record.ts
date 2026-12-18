// The stored form of the registry: one sealed record per issuer and one sealed index entry per id.
import {
  base64urlDecode,
  base64urlEncode,
  canonicalJson,
  hkdfSha256,
  hmacSha256,
  sha256Base64url,
  timingSafeEqual,
} from '@frontmcp/utils';

import type { WagActivationRule, WagStoredEntry } from './wag.registry.types';

/**
 * The record layout this server writes; a reader refuses a higher one and migrates a lower one.
 * @experimental
 */
export const WAG_REGISTRY_SCHEMA_VERSION = 1;

/**
 * The HKDF label the record MAC key is derived under, from `JWT_SECRET`.
 * @experimental
 */
export const WAG_REGISTRY_MAC_LABEL = 'frontmcp/wag-registry';

/**
 * Where an issuer's record is: `wag-registry:iss:<sha256(iss)>`.
 * @experimental
 */
export const WAG_REGISTRY_ISSUER_KEY_PREFIX = 'wag-registry:iss:';

/**
 * Where an id is claimed or tombstoned: `wag-registry:id:<id>`.
 * @experimental
 */
export const WAG_REGISTRY_ID_KEY_PREFIX = 'wag-registry:id:';

/**
 * Every entry of one issuer, with the revision a compare-and-set write raises.
 * @experimental
 */
export interface WagRegistryRecord {
  schemaVersion: number;
  issuer: string;
  revision: number;
  entries: WagStoredEntry[];
}

/**
 * Who holds an id: the issuer of its entry, and whether the entry was removed (then the id is never used again).
 * @experimental
 */
export interface WagRegistryIdRecord {
  schemaVersion: number;
  id: string;
  issuer: string;
  removed: boolean;
  /** A random value, so a claim can be released only by the write that made it. */
  nonce: string;
  /** When an add claimed the id, in ms since the epoch; unset once its entry is written, and on a tombstone. */
  claimedAt?: number;
}

/**
 * Why a stored value was not used.
 * @experimental
 */
export type WagRegistryRecordProblem = 'malformed' | 'newer_schema' | 'bad_mac' | 'wrong_key';

/**
 * A stored value read back: its content and whether a previous key sealed it, or why it was not used.
 * @experimental
 */
export type WagRegistryOpened<T> = { value: T; sealedWithPreviousKey: boolean } | { problem: WagRegistryRecordProblem };

/**
 * The keys a stored value may be sealed with: one key, or the current key first and then previous ones.
 * @experimental
 */
export type WagRegistryMacKeys = Uint8Array | readonly Uint8Array[];

/**
 * The storage key of an issuer's record.
 * @experimental
 */
export function wagRegistryIssuerKey(issuer: string): string {
  return `${WAG_REGISTRY_ISSUER_KEY_PREFIX}${sha256Base64url(issuer)}`;
}

/**
 * The storage key of an id's claim.
 * @experimental
 */
export function wagRegistryIdKey(id: string): string {
  return `${WAG_REGISTRY_ID_KEY_PREFIX}${id}`;
}

/**
 * The record MAC key: HKDF-SHA256 of the server secret under {@link WAG_REGISTRY_MAC_LABEL}.
 * @experimental
 */
export function wagRegistryMacKey(secret: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  return hkdfSha256(secret, new Uint8Array(0), encoder.encode(WAG_REGISTRY_MAC_LABEL), 32);
}

/**
 * The stored form of a value: its canonical JSON with an HMAC-SHA256 over it, bound to the storage key.
 * @experimental
 */
export function sealWagRegistryValue(storageKey: string, value: object, macKey: Uint8Array): string {
  const body = canonicalJson(value);
  return JSON.stringify({ body, mac: macOf(storageKey, body, macKey) });
}

/**
 * Sealed again with `macKey`, with the same body (so the same revision); undefined when the value is malformed.
 * @experimental
 */
export function resealWagRegistryValue(storageKey: string, raw: string, macKey: Uint8Array): string | undefined {
  const sealed = sealedPartsOf(raw);
  if (sealed === undefined) return undefined;
  return JSON.stringify({ body: sealed.body, mac: macOf(storageKey, sealed.body, macKey) });
}

/**
 * Read a sealed record back: refused when its MAC fails under every key, it names another issuer, or its schema is
 * newer.
 * @experimental
 */
export function openWagRegistryRecord(
  storageKey: string,
  raw: string,
  macKeys: WagRegistryMacKeys,
): WagRegistryOpened<WagRegistryRecord> {
  const opened = openSealed(storageKey, raw, macKeys);
  if ('problem' in opened) return opened;
  const record = opened.value as Partial<WagRegistryRecord>;
  if (typeof record.schemaVersion !== 'number' || typeof record.issuer !== 'string') return { problem: 'malformed' };
  if (record.schemaVersion > WAG_REGISTRY_SCHEMA_VERSION) return { problem: 'newer_schema' };
  if (wagRegistryIssuerKey(record.issuer) !== storageKey) return { problem: 'wrong_key' };
  if (!Array.isArray(record.entries) || typeof record.revision !== 'number') return { problem: 'malformed' };
  return {
    value: migrateWagRegistryRecord(record as WagRegistryRecord),
    sealedWithPreviousKey: opened.sealedWithPreviousKey,
  };
}

/**
 * Read a sealed id claim back, with the checks of {@link openWagRegistryRecord}.
 * @experimental
 */
export function openWagRegistryIdRecord(
  storageKey: string,
  raw: string,
  macKeys: WagRegistryMacKeys,
): WagRegistryOpened<WagRegistryIdRecord> {
  const opened = openSealed(storageKey, raw, macKeys);
  if ('problem' in opened) return opened;
  const record = opened.value as Partial<WagRegistryIdRecord>;
  if (typeof record.schemaVersion !== 'number' || typeof record.id !== 'string') return { problem: 'malformed' };
  if (record.schemaVersion > WAG_REGISTRY_SCHEMA_VERSION) return { problem: 'newer_schema' };
  if (wagRegistryIdKey(record.id) !== storageKey || typeof record.issuer !== 'string') return { problem: 'wrong_key' };
  return {
    value: { ...(record as WagRegistryIdRecord), schemaVersion: WAG_REGISTRY_SCHEMA_VERSION },
    sealedWithPreviousKey: opened.sealedWithPreviousKey,
  };
}

/**
 * A record of a lower schema version in the current layout; version 1 is the first, so only the number changes.
 * @experimental
 */
export function migrateWagRegistryRecord(record: WagRegistryRecord): WagRegistryRecord {
  if (record.schemaVersion === WAG_REGISTRY_SCHEMA_VERSION) return record;
  return { ...record, schemaVersion: WAG_REGISTRY_SCHEMA_VERSION };
}

/**
 * Whether a grant's `aud_tenant` is the activation value whose hash a rule holds; compared in constant time.
 * @experimental
 */
export function wagAudTenantActivates(rule: WagActivationRule, audTenant: unknown): boolean {
  if (typeof audTenant !== 'string' || audTenant === '') return false;
  const given = base64urlDecode(sha256Base64url(audTenant));
  const expected = base64urlDecode(rule.sha256);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function openSealed(storageKey: string, raw: string, macKeys: WagRegistryMacKeys): WagRegistryOpened<unknown> {
  const sealed = sealedPartsOf(raw);
  if (sealed === undefined) return { problem: 'malformed' };
  const { body, mac } = sealed;
  let given: Uint8Array;
  try {
    given = base64urlDecode(mac);
  } catch {
    return { problem: 'bad_mac' };
  }
  const keys = macKeys instanceof Uint8Array ? [macKeys] : macKeys;
  const keyIndex = keys.findIndex((macKey) => macMatches(storageKey, body, macKey, given));
  if (keyIndex < 0) return { problem: 'bad_mac' };
  try {
    return { value: JSON.parse(body), sealedWithPreviousKey: keyIndex > 0 };
  } catch {
    return { problem: 'malformed' };
  }
}

function sealedPartsOf(raw: string): { body: string; mac: string } | undefined {
  let sealed: unknown;
  try {
    sealed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const { body, mac } = (sealed ?? {}) as { body?: unknown; mac?: unknown };
  if (typeof body !== 'string' || typeof mac !== 'string') return undefined;
  return { body, mac };
}

function macMatches(storageKey: string, body: string, macKey: Uint8Array, given: Uint8Array): boolean {
  const expected = base64urlDecode(macOf(storageKey, body, macKey));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function macOf(storageKey: string, body: string, macKey: Uint8Array): string {
  const encoder = new TextEncoder();
  return base64urlEncode(hmacSha256(macKey, encoder.encode(`${storageKey}\n${body}`)));
}
