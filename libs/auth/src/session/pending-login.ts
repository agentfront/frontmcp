/**
 * A sign-in verified at `/oauth/callback` and kept on the pending authorization
 * while the user picks tools on the consent screen.
 *
 * It is sealed (AES-256-GCM, key derived from the server secret and bound to
 * the pending authorization id) because it may hold the credentials an
 * `authenticate()` verifier returned, and pending records can live in a shared
 * store (Redis, SQLite).
 */
import {
  base64urlDecode,
  base64urlEncode,
  decryptAesGcm,
  encryptAesGcm,
  hkdfSha256,
  randomBytes,
} from '@frontmcp/utils';

/** What a completed sign-in contributes to the authorization code. */
export interface PendingLoginState {
  /** The signed-in subject. */
  sub: string;
  email?: string;
  name?: string;
  /** Custom claims returned by `authenticate()`. */
  claims?: Record<string, unknown>;
  /** Credentials returned by `authenticate()`, stored in the vault when the code is minted. */
  credentials?: Array<{ key: string; secret: string; metadata?: Record<string, unknown> }>;
  /** Set for a sign-in `/oauth/callback` verified; absent on the profile an incremental ticket carried. */
  signedIn?: boolean;
}

const SALT = new TextEncoder().encode('frontmcp-pending-login');

type SealedPart = 'pending-login' | 'pending-items';

function keyFor(secret: Uint8Array, pendingAuthId: string, part: SealedPart): Uint8Array {
  return hkdfSha256(secret, SALT, new TextEncoder().encode(`${part}:${pendingAuthId}`), 32);
}

function seal(secret: Uint8Array, pendingAuthId: string, part: SealedPart, value: unknown): string {
  const iv = randomBytes(12);
  const plaintext = new TextEncoder().encode(JSON.stringify(value));
  const { ciphertext, tag } = encryptAesGcm(keyFor(secret, pendingAuthId, part), plaintext, iv);
  return [iv, tag, ciphertext].map((bytes) => base64urlEncode(bytes)).join('.');
}

function open(secret: Uint8Array, pendingAuthId: string, part: SealedPart, sealed: string): unknown {
  try {
    const [iv, tag, ciphertext] = sealed.split('.').map((bytes) => base64urlDecode(bytes));
    if (!iv || !tag || !ciphertext) return undefined;
    const plaintext = decryptAesGcm(keyFor(secret, pendingAuthId, part), ciphertext, iv, tag);
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return undefined;
  }
}

/** Seal a verified sign-in for the pending authorization `pendingAuthId`. */
export function sealPendingLogin(secret: Uint8Array, pendingAuthId: string, state: PendingLoginState): string {
  return seal(secret, pendingAuthId, 'pending-login', state);
}

/**
 * Open a sealed sign-in. Returns `undefined` when it was sealed for another
 * pending authorization, with another secret, or was tampered with.
 */
export function openPendingLogin(
  secret: Uint8Array,
  pendingAuthId: string,
  sealed: string,
): PendingLoginState | undefined {
  const state = open(secret, pendingAuthId, 'pending-login', sealed) as PendingLoginState | undefined;
  return typeof state?.sub === 'string' && state.sub.length > 0 ? state : undefined;
}

/** Seal the items the `auth.extras` handlers added during a pending authorization: they may hold keys users entered. */
export function sealPendingItems(secret: Uint8Array, pendingAuthId: string, items: Record<string, unknown[]>): string {
  return seal(secret, pendingAuthId, 'pending-items', items);
}

/** Open items {@link sealPendingItems} sealed for this pending authorization; undefined for anything else. */
export function openPendingItems(
  secret: Uint8Array,
  pendingAuthId: string,
  sealed: string,
): Record<string, unknown[]> | undefined {
  const items = open(secret, pendingAuthId, 'pending-items', sealed);
  return items && typeof items === 'object' ? (items as Record<string, unknown[]>) : undefined;
}
