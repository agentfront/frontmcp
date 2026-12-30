/**
 * Signed messages between the instances of one deployment on a shared Redis (the session-end channel and the
 * relay channel). `sig` is an HMAC-SHA256 of the message under a key derived from `MCP_SESSION_SECRET`, and
 * an instance acts only on messages whose signature verifies. `sent` says where, when and as what a message was sent:
 * an instance acts once on a message sent to its channel, and not on one sent more than a minute ago by its own clock.
 */

import { getKey } from '@frontmcp/auth/schemas';
import {
  base64urlDecode,
  base64urlEncode,
  bytesToHex,
  hkdfSha256,
  hmacSha256,
  randomUUID,
  timingSafeEqual,
} from '@frontmcp/utils';

const encoder = new TextEncoder();
const KEY_SALT = encoder.encode('frontmcp/instance-channel/v1');
const SIGNATURE_BYTES = 32;
const SIGNED_TAIL = /,?"sig":"([A-Za-z0-9_-]{43})"}$/;

/** How far the clocks of two instances may be apart, with the time a message takes. */
const MAX_MESSAGE_AGE_MS = 60_000;

/** What a published message says of its sending: the channel, the time, and an id of its own. */
interface SentStamp {
  to: string;
  at: number;
  id: string;
}

/** The channels whose messages are signed, each with its own key. */
export type SignedChannel = 'session-end' | 'relay' | 'session-messages' | 'changes';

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

/** The message as published on `channel`: its JSON with `sent`, and `sig` appended as the last field. */
export function signChannelMessage(key: Uint8Array, channel: string, message: object): string {
  const sent: SentStamp = { to: channel, at: Date.now(), id: randomUUID() };
  const body = JSON.stringify({ ...message, sent });
  return `${body.slice(0, -1)},"sig":"${signatureOf(key, body)}"}`;
}

/** Reads the signed messages of one channel for an instance that listens on it. */
export class SignedChannelReader {
  /** The messages already read, by id, until they are too old to be read again; oldest first. */
  private readonly read = new Map<string, number>();
  private warnedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly channel: string,
    private readonly logger?: { warn(message: string): void },
  ) {}

  /** The message a published text carries, once, when it was signed under `key` for this channel within the last minute. */
  accept(key: Uint8Array, raw: string): object | undefined {
    const verified = verifyChannelMessage(key, raw) as { sent?: Partial<SentStamp> } | undefined;
    if (!verified) return undefined;
    const { sent, ...message } = verified;
    if (!sent) return this.drop('it does not say when it was sent. Run FrontMCP 2.0 or later on every instance');
    const now = Date.now();
    for (const [id, until] of this.read) {
      if (until >= now) break;
      this.read.delete(id);
    }
    if (sent.to !== this.channel) return undefined;
    const age = now - Number(sent.at);
    if (!(Math.abs(age) <= MAX_MESSAGE_AGE_MS)) {
      const apart = `${Math.round(Math.abs(age) / 1000)} s ${age > 0 ? 'behind' : 'ahead of'}`;
      return this.drop(`the time it was sent is ${apart} the clock here. Keep the clocks in step (NTP)`);
    }
    if (sent.id === undefined || this.read.has(sent.id)) return undefined;
    this.read.set(sent.id, now + 2 * MAX_MESSAGE_AGE_MS);
    return message;
  }

  /** Say, once a minute at most, why messages of another instance are not acted on. */
  private drop(reason: string): undefined {
    const now = Date.now();
    if (now - this.warnedAt < MAX_MESSAGE_AGE_MS) return;
    this.warnedAt = now;
    this.logger?.warn(`Dropped a message from another instance: ${reason}`);
  }
}

/** The object a published text carries, when its signature verifies under `key`; otherwise undefined. */
function verifyChannelMessage(key: Uint8Array, raw: string): unknown {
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
