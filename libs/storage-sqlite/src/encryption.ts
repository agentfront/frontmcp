/**
 * Encryption Layer for SQLite Storage
 *
 * Provides AES-256-GCM encryption for stored values using @frontmcp/utils crypto.
 * Keys are stored in plaintext (needed for lookups); only values are encrypted. A value is bound to its row (its
 * key and its expiry) as associated data, so it opens only there.
 */

import {
  base64urlDecode,
  base64urlEncode,
  decryptAesGcm,
  EarlierValuesPolicy,
  encryptAesGcm,
  hkdfSha256,
  randomBytes,
} from '@frontmcp/utils';

/**
 * Thrown when a stored value cannot be decrypted: the encryption secret differs
 * from the one the value was written with, or the value or the row it is in was changed outside the store.
 */
export class SqliteDecryptionError extends Error {
  readonly code: string = 'SQLITE_DECRYPTION_FAILED';
  constructor(
    message = 'SqliteKvStore: failed to decrypt a stored value. The encryption secret differs from the one the database ' +
      'was written with, or the value or its row (the key, the expiry) was changed outside the store. Restore the ' +
      'original secret, or delete the database file to start empty.',
  ) {
    super(message);
    this.name = 'SqliteDecryptionError';
  }
}

/** Thrown for a value that a version before 2.0.0 wrote, which is not bound to its row: see `encryption.earlierValues`. */
export class SqliteEarlierValueError extends SqliteDecryptionError {
  override readonly code = 'SQLITE_EARLIER_VALUE';
  constructor() {
    super(new EarlierValuesPolicy('SQLite storage', 'encryption.earlierValues', 'refuse').refusal);
    this.name = 'SqliteEarlierValueError';
  }
}

const HKDF_SALT = new TextEncoder().encode('frontmcp-sqlite-storage-v1');
const HKDF_INFO = new TextEncoder().encode('aes-256-gcm-value-encryption');
const KEY_LENGTH = 32; // AES-256

/**
 * Derives a 256-bit encryption key from a user-provided secret using HKDF-SHA256.
 *
 * @param secret - User-provided secret key material
 * @returns 32-byte encryption key
 */
export function deriveEncryptionKey(secret: string): Uint8Array {
  const ikm = new TextEncoder().encode(secret);
  return hkdfSha256(ikm, HKDF_SALT, HKDF_INFO, KEY_LENGTH);
}

/**
 * Encrypted value formats stored in the database.
 * - Bound to its row: v2:base64url(iv):base64url(tag):base64url(ciphertext), with the row as associated data
 * - Without a row (written before 2.0.0, or by `encryptValue()` without one): base64url(iv):base64url(tag):base64url(ciphertext)
 */
const SEPARATOR = ':';
const BOUND_MARK = 'v2';

/** What identifies the row a value is stored in: its table, its key, and the columns the store acts on. */
export type SqliteRowIdentity = readonly (string | number | null)[];

/** Whether a stored text is marked as bound to its row. */
export function isBoundValue(encrypted: string): boolean {
  return encrypted.startsWith(`${BOUND_MARK}${SEPARATOR}`);
}

function associatedData(row: SqliteRowIdentity): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(row));
}

/**
 * Encrypts a plaintext value using AES-256-GCM.
 *
 * @param key - 32-byte encryption key (from deriveEncryptionKey)
 * @param plaintext - The value to encrypt
 * @param row - The row the value is stored in. With it, the value opens only for the same row.
 * @returns Encrypted string in format: [v2:]base64url(iv):base64url(tag):base64url(ciphertext)
 */
export function encryptValue(key: Uint8Array, plaintext: string, row?: SqliteRowIdentity): string {
  const iv = randomBytes(12); // 96-bit nonce for AES-GCM
  const plaintextBytes = new TextEncoder().encode(plaintext);
  const { ciphertext, tag } = encryptAesGcm(key, plaintextBytes, iv, row && associatedData(row));

  const parts = [base64urlEncode(iv), base64urlEncode(tag), base64urlEncode(ciphertext)];
  return (row ? [BOUND_MARK, ...parts] : parts).join(SEPARATOR);
}

/**
 * Decrypts an encrypted value using AES-256-GCM.
 * With a row, only a value bound to it opens.
 *
 * @param key - 32-byte encryption key (from deriveEncryptionKey)
 * @param encrypted - Encrypted string from encryptValue
 * @param row - The row the value was read from; omit it for a value that was encrypted without one
 * @returns Decrypted plaintext string
 * @throws SqliteEarlierValueError if there is a row and the value is bound to none
 * @throws Error if the value or its row was changed, or the key is wrong
 */
export function decryptValue(key: Uint8Array, encrypted: string, row?: SqliteRowIdentity): string {
  const isBound = isBoundValue(encrypted);
  const parts = (isBound ? encrypted.slice(BOUND_MARK.length + 1) : encrypted).split(SEPARATOR);
  if (parts.length !== 3) {
    throw new Error('Invalid encrypted value format');
  }
  if (row && !isBound) throw new SqliteEarlierValueError();

  const iv = base64urlDecode(parts[0]);
  const tag = base64urlDecode(parts[1]);
  const ciphertext = base64urlDecode(parts[2]);

  try {
    return new TextDecoder().decode(decryptAesGcm(key, ciphertext, iv, tag, row && associatedData(row)));
  } catch {
    throw new SqliteDecryptionError();
  }
}
