/**
 * Signed messages between the instances of one deployment on a shared Redis (the session-end channel and the
 * relay channel). `sig` is an HMAC-SHA256 of the message under a key derived from `MCP_SESSION_SECRET`, and
 * an instance acts only on messages whose signature verifies.
 */

import { getKey } from '@frontmcp/auth/schemas';
import { base64urlDecode, base64urlEncode, bytesToHex, hkdfSha256, hmacSha256, timingSafeEqual } from '@frontmcp/utils';

const encoder = new TextEncoder();
const KEY_SALT = encoder.encode('frontmcp/instance-channel/v1');
const SIGNATURE_BYTES = 32;
const SIGNED_TAIL = /,?"sig":"([A-Za-z0-9_-]{43})"}$/;

/** The channels whose messages are signed, each with its own key. */
export type SignedChannel = 'session-end' | 'relay';

/** The key of a channel, derived from the session secret this deployment shares. */
export function deriveChannelKey(channel: SignedChannel): Uint8Array {
  return hkdfSha256(getKey(), KEY_SALT, encoder.encode(channel), SIGNATURE_BYTES);
}

/** A short public name for a key, which sets instances with different session secrets on different channels. */
export function channelKeyId(key: Uint8Array): string {
  return bytesToHex(hmacSha256(key, encoder.encode('channel-id'))).slice(0, 16);
}

function signatureOf(key: Uint8Array, body: string): string {
  return base64urlEncode(hmacSha256(key, encoder.encode(body)));
}

/** The message as published: its JSON with `sig` appended as the last field. */
export function signChannelMessage(key: Uint8Array, message: object): string {
  const body = JSON.stringify(message);
  const separator = body.length > 2 ? ',' : '';
  return `${body.slice(0, -1)}${separator}"sig":"${signatureOf(key, body)}"}`;
}

/** The message a published text carries, when its signature verifies under `key`; otherwise undefined. */
export function verifyChannelMessage(key: Uint8Array, raw: string): unknown {
  const tail = SIGNED_TAIL.exec(raw);
  if (!tail) return undefined;
  const body = `${raw.slice(0, tail.index)}}`;
  const expected = base64urlDecode(signatureOf(key, body));
  const presented = base64urlDecode(tail[1]);
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return undefined;
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}
