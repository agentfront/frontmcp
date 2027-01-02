import {
  base64urlDecode,
  base64urlEncode,
  decryptAesGcm,
  encryptAesGcm,
  hkdfSha256,
  randomBytes,
  secretFromEnv,
  type EncBlob,
} from '@frontmcp/utils';

import { getOrCreatePersistedSecret } from './remember.secret-persistence';
import type { RememberScope } from './remember.types';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Encrypted blob structure for storage: EncBlob from @frontmcp/utils, with `v: 2` when it is bound to the storage key
 * it is stored under. Versions before 2.0.0 wrote none.
 */
export type EncryptedBlob = EncBlob & { v?: 2 };

/**
 * Key derivation source configuration.
 */
export type EncryptionKeySource =
  | (ScopeKeySource & {
      /** The secret keys are derived from, in place of the server secret (`encryption.customKey`). */
      secret?: string;
    })
  | { type: 'custom'; key: string };

type ScopeKeySource =
  | { type: 'session'; sessionId: string }
  | { type: 'user'; userId: string }
  | { type: 'tool'; toolName: string; sessionId: string }
  | { type: 'global' };

// ─────────────────────────────────────────────────────────────────────────────
// Key Derivation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Get the base secret for key derivation (used for user/global scopes).
 * Tries environment variables, falls back to persisted secret.
 *
 * NOTE: This is async because it may need to load/generate a persisted secret.
 */
async function getBaseSecret(): Promise<string> {
  return (
    secretFromEnv('REMEMBER_SECRET') ??
    secretFromEnv('MCP_MEMORY_SECRET') ??
    secretFromEnv('MCP_SESSION_SECRET') ??
    getOrCreatePersistedSecret()
  );
}

/** The secret a scope's keys are derived from: `encryption.customKey` when set, otherwise the server secret. */
async function secretFor(source: ScopeKeySource & { secret?: string }): Promise<string> {
  return source.secret ? source.secret : getBaseSecret();
}

/** Text encoder for string to Uint8Array conversion */
const textEncoder = new TextEncoder();

/**
 * Derive a 256-bit encryption key based on the source.
 * Uses HKDF-SHA256 from @frontmcp/utils.
 *
 * Key derivation strategy:
 * - session: IKM = baseSecret + sessionId
 * - tool: IKM = baseSecret + sessionId (tool name in context)
 * - user: IKM = baseSecret + userId
 * - global: IKM = baseSecret
 * - custom: IKM = custom key
 *
 * SECURITY (GHSA-h6f4-jg8x-38gj): session and tool scopes used the session id ALONE as input
 * keying material. A session id is not a secret — the client knows it, it travels in the
 * `mcp-session-id` header, and in stateless mode it is the fixed public constant
 * `__stateless__`. Anyone who knew it could recompute the key and decrypt the stored blobs,
 * so encryption at rest protected nothing. Mixing in the server secret makes the key depend
 * on something the client does not hold.
 *
 * The server secret must be the SAME on every instance that shares a store; set
 * `REMEMBER_SECRET` (or `MCP_MEMORY_SECRET` / `MCP_SESSION_SECRET`) in any distributed
 * deployment, otherwise each instance generates its own and cannot read the others' entries.
 */
export async function deriveEncryptionKey(source: EncryptionKeySource): Promise<Uint8Array> {
  const salt = textEncoder.encode('remember-plugin-v1');

  let ikm: string;
  let context: string;

  switch (source.type) {
    case 'session':
      ikm = (await secretFor(source)) + source.sessionId;
      context = `remember:session:${source.sessionId}`;
      break;

    case 'tool':
      ikm = (await secretFor(source)) + source.sessionId;
      context = `remember:tool:${source.toolName}:${source.sessionId}`;
      break;

    case 'user':
      // User-scoped: use baseSecret + userId as IKM
      ikm = (await secretFor(source)) + source.userId;
      context = `remember:user:${source.userId}`;
      break;

    case 'global':
      // Global-scoped: use baseSecret as IKM
      ikm = await secretFor(source);
      context = 'remember:global';
      break;

    case 'custom':
      // Custom: use provided key as IKM
      ikm = source.key;
      context = `remember:custom:${source.key}`;
      break;
  }

  const ikmBytes = textEncoder.encode(ikm);
  const info = textEncoder.encode(context);

  return hkdfSha256(ikmBytes, salt, info, 32);
}

/**
 * Get the encryption key source based on scope and context.
 */
export function getKeySourceForScope(
  scope: RememberScope,
  context: {
    sessionId: string;
    userId?: string;
    toolName?: string;
  },
  secret?: string,
): EncryptionKeySource {
  switch (scope) {
    case 'session':
      return { type: 'session', sessionId: context.sessionId, secret };
    case 'user':
      return { type: 'user', userId: context.userId ?? 'anonymous', secret };
    case 'tool':
      return {
        type: 'tool',
        toolName: context.toolName ?? 'unknown',
        sessionId: context.sessionId,
        secret,
      };
    case 'global':
      return { type: 'global', secret };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Encryption / Decryption
// ─────────────────────────────────────────────────────────────────────────────

/** Text decoder for Uint8Array to string conversion */
const textDecoder = new TextDecoder();

/**
 * Encrypt a value using AES-256-GCM.
 * Uses @frontmcp/utils crypto for cross-platform support.
 *
 * @param data - Value to encrypt (will be JSON serialized)
 * @param keySource - Key derivation source
 * @param storageKey - The key it is stored under. With it, the blob opens only for the same key
 * @returns Encrypted blob
 */
export async function encryptValue(
  data: unknown,
  keySource: EncryptionKeySource,
  storageKey?: string,
): Promise<EncryptedBlob> {
  const key = await deriveEncryptionKey(keySource);
  const plaintext = textEncoder.encode(JSON.stringify(data));
  const iv = randomBytes(12);

  const boundTo = storageKey === undefined ? undefined : textEncoder.encode(storageKey);
  const { ciphertext, tag } = encryptAesGcm(key, plaintext, iv, boundTo);

  return {
    alg: 'A256GCM',
    ...(boundTo && { v: 2 }),
    iv: base64urlEncode(iv),
    tag: base64urlEncode(tag),
    data: base64urlEncode(ciphertext),
  };
}

/**
 * Decrypt an encrypted blob.
 * Uses @frontmcp/utils crypto for cross-platform support.
 *
 * @param blob - Encrypted blob to decrypt
 * @param keySource - Key derivation source (must match encryption)
 * @param storageKey - The key it was read from, which a blob with `v: 2` has to match
 * @returns Decrypted and parsed value, or null if decryption fails
 */
export async function decryptValue<T = unknown>(
  blob: EncryptedBlob,
  keySource: EncryptionKeySource,
  storageKey?: string,
): Promise<T | null> {
  try {
    const key = await deriveEncryptionKey(keySource);

    const iv = base64urlDecode(blob.iv);
    const tag = base64urlDecode(blob.tag);
    const ciphertext = base64urlDecode(blob.data);

    const boundTo = blob.v === undefined ? undefined : textEncoder.encode(storageKey ?? '');
    const decrypted = decryptAesGcm(key, ciphertext, iv, tag, boundTo);

    return JSON.parse(textDecoder.decode(decrypted)) as T;
  } catch {
    // Authentication failure is indistinguishable from "no such entry" to the caller. After
    // the GHSA-h6f4-jg8x-38gj key-derivation change, entries written by an earlier version
    // land here: the memory reads as absent rather than raising. Operators upgrading across
    // that change should purge the `session:` and `tool:` prefixes rather than rely on these
    // entries silently disappearing — see the plugin's upgrade note.
    return null;
  }
}

/**
 * Serialize encrypted blob to a string for storage.
 */
export function serializeBlob(blob: EncryptedBlob): string {
  return JSON.stringify(blob);
}

/**
 * Deserialize a string back to encrypted blob.
 */
export function deserializeBlob(str: string): EncryptedBlob | null {
  try {
    const parsed = JSON.parse(str);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.alg === 'A256GCM' &&
      (parsed.v === undefined || parsed.v === 2) &&
      typeof parsed.iv === 'string' &&
      typeof parsed.tag === 'string' &&
      typeof parsed.data === 'string'
    ) {
      return parsed as EncryptedBlob;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Convenience function to encrypt and serialize in one step.
 */
export async function encryptAndSerialize(
  data: unknown,
  keySource: EncryptionKeySource,
  storageKey?: string,
): Promise<string> {
  const blob = await encryptValue(data, keySource, storageKey);
  return serializeBlob(blob);
}

/**
 * Convenience function to deserialize and decrypt in one step.
 */
export async function deserializeAndDecrypt<T = unknown>(
  str: string,
  keySource: EncryptionKeySource,
  storageKey?: string,
): Promise<T | null> {
  const blob = deserializeBlob(str);
  if (!blob) return null;
  return decryptValue<T>(blob, keySource, storageKey);
}
