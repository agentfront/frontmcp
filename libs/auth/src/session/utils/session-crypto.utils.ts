// session/utils/session-crypto.utils.ts
//
// Core session encryption/decryption utilities extracted from SDK's session-id.utils.ts.
// These are pure crypto operations that don't depend on SDK framework primitives.

import {
  decryptValue,
  encryptValue,
  getMachineId,
  getRuntimeContext,
  isProduction,
  secretFromEnv,
  sha256,
} from '@frontmcp/utils';

import { SessionSecretRequiredError } from '../../errors/auth-internal.errors';

// Cached encryption key (derived once per process)
let cachedKey: Uint8Array | null = null;

/**
 * Symmetric key derived from secret or machine id (stable for the process).
 * Uses getMachineId() from authorization module as single source of truth.
 *
 * SECURITY: In production, MCP_SESSION_SECRET is REQUIRED.
 * A distributed deployment requires it too, since every response there carries the machine id.
 * Falls back to getMachineId() only in development/test environments.
 *
 * @throws Error if MCP_SESSION_SECRET is not set in production or in a distributed deployment
 */
export function getKey(): Uint8Array {
  if (cachedKey) return cachedKey;

  const secret = secretFromEnv('MCP_SESSION_SECRET');

  if (!secret) {
    // Fail fast in production - machine ID is not secure for production use
    if (isProduction()) {
      throw new SessionSecretRequiredError('session ID encryption');
    }
    if (getRuntimeContext().deployment === 'distributed') {
      throw new SessionSecretRequiredError(
        'session ID encryption in a distributed deployment, whose responses carry the machine id: ' +
          'set MCP_SESSION_SECRET (openssl rand -hex 32)',
      );
    }
    // Development/test fallback - log warning
    console.warn(
      '[SessionIdUtils] Using machine ID as session encryption secret - NOT SECURE FOR PRODUCTION. ' +
        'Set MCP_SESSION_SECRET environment variable for secure session encryption.',
    );
  }

  const base = secret || getMachineId();
  cachedKey = sha256(new TextEncoder().encode(base)); // 32 bytes
  return cachedKey;
}

/**
 * Whether `MCP_SESSION_SECRET` is set, so session ids are encrypted with it rather than the machine-id fallback
 * that production refuses.
 */
export function isSessionSecretConfigured(): boolean {
  return secretFromEnv('MCP_SESSION_SECRET') !== undefined;
}

/**
 * Encrypt an object to a compact session ID format (iv.tag.ct).
 */
export function encryptJson(obj: unknown): string {
  const key = getKey();
  const encrypted = encryptValue(obj, key);
  // Pack iv.tag.ct as base64url format (matches decryptValue expected input)
  return `${encrypted.iv}.${encrypted.tag}.${encrypted.data}`;
}

/** The 96-bit AES-GCM nonce `encryptJson` writes: 16 base64url characters. */
const SESSION_ID_IV_LENGTH = 16;
/** The 128-bit AES-GCM tag `encryptJson` writes: 22 base64url characters. */
const SESSION_ID_TAG_LENGTH = 22;

/** The value of a base64url character, or -1 for any other character (`=` padding, `+` and `/` included). */
function base64urlValue(code: number): number {
  if (code >= 65 && code <= 90) return code - 65; // A-Z
  if (code >= 97 && code <= 122) return code - 71; // a-z
  if (code >= 48 && code <= 57) return code + 4; // 0-9
  if (code === 45) return 62; // -
  if (code === 95) return 63; // _
  return -1;
}

/**
 * Whether `part` is the one base64url string (RFC 4648 §5, unpadded) that encodes its bytes: only
 * base64url characters, a length a byte string can have, and no bit set past the last byte.
 *
 * Decoders ignore those last bits, so a part whose length is 2 or 3 modulo 4 has other spellings
 * that decode to the same bytes (`QQ`, `QR` … `QZ`, and `Qa` … `Qf`, all decode to `A`). This is the
 * check `Buffer.from(part, 'base64url').toString('base64url') === part` makes, without `Buffer`.
 */
export function isCanonicalBase64url(part: string): boolean {
  const length = part.length;
  if (length === 0 || length % 4 === 1) return false;
  let last = 0;
  for (let i = 0; i < length; i++) {
    last = base64urlValue(part.charCodeAt(i));
    if (last < 0) return false;
  }
  // The last character carries 4 unused bits after 1 byte (length 2 mod 4), 2 after 2 bytes (length 3 mod 4)
  const unusedBits = length % 4 === 2 ? 0x0f : length % 4 === 3 ? 0x03 : 0;
  return (last & unusedBits) === 0;
}

/**
 * Whether `sessionId` is spelled exactly as `encryptJson` writes one: three canonical base64url parts
 * (`iv.tag.ct`), a 12-byte nonce and a 16-byte tag. Each session has this one spelling. Another
 * spelling of the same bytes is not the session's id, and decrypts to nothing.
 */
export function isCanonicalSessionId(sessionId: string): boolean {
  if (typeof sessionId !== 'string') return false;
  const parts = sessionId.split('.');
  if (parts.length !== 3) return false;
  const [iv, tag, ct] = parts;
  return (
    iv.length === SESSION_ID_IV_LENGTH &&
    tag.length === SESSION_ID_TAG_LENGTH &&
    isCanonicalBase64url(iv) &&
    isCanonicalBase64url(tag) &&
    isCanonicalBase64url(ct)
  );
}

/**
 * Low-level decryption that returns the raw JSON payload or null if the
 * session ID format is invalid. Crypto/parsing errors may throw; use
 * {@link safeDecrypt} for a version that catches all errors and returns null.
 *
 * Only the spelling `encryptJson` writes is decrypted ({@link isCanonicalSessionId}): any other
 * spelling of the same bytes is null, as an unknown id is, so a session is always named by one string.
 */
export function decryptSessionJson(sessionId: string): unknown {
  if (!isCanonicalSessionId(sessionId)) return null;
  const [ivB64, tagB64, ctB64] = sessionId.split('.');

  const key = getKey();
  return decryptValue({ alg: 'A256GCM', iv: ivB64, tag: tagB64, data: ctB64 }, key);
}

/**
 * Safe wrapper around decryptSessionJson that catches crypto/parse errors.
 */
export function safeDecrypt(sessionId: string): unknown {
  try {
    return decryptSessionJson(sessionId);
  } catch {
    return null;
  }
}

/**
 * Reset the cached key. Useful for testing.
 * @internal
 */
export function resetCachedKey(): void {
  cachedKey = null;
}
