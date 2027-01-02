import { bytesToHex, hkdfSha256, hmacSha256, randomBytes, secretFromEnv } from '@frontmcp/utils';

const encoder = new TextEncoder();
const SESSION_KEY_SALT = encoder.encode('frontmcp/feature-flag-session/v1');

/** The key of a process without `MCP_SESSION_SECRET`, made when it first needs one. */
let processKey: Uint8Array | undefined;

function sessionKey(): Uint8Array {
  const secret = secretFromEnv('MCP_SESSION_SECRET');
  if (!secret) return (processKey ??= randomBytes(32));
  return hkdfSha256(encoder.encode(secret), SESSION_KEY_SALT, new Uint8Array(), 32);
}

/**
 * What a flag service knows a session by, and what an adapter gets as `sessionId`: a keyed hash of its id, 32 hex
 * digits. It is the same for every request of the session, on every instance with the same `MCP_SESSION_SECRET`;
 * without one, each process has its own key. Use it to target a session whose id you have.
 */
export function featureFlagSessionId(sessionId: string): string {
  return bytesToHex(hmacSha256(sessionKey(), encoder.encode(sessionId))).slice(0, 32);
}
