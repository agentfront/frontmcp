/**
 * Seals the caller of a background run while the run waits to start in another place than the call that asked for it,
 * such as a Cloudflare Durable Object.
 */
import {
  base64urlDecode,
  base64urlEncode,
  decryptAesGcm,
  encryptAesGcm,
  hkdfSha256,
  randomBytes,
  secretFromEnv,
} from '@frontmcp/utils';

import { SessionSecretRequiredError } from '../../errors/auth-internal.errors';

/** The seal's own key: no session id or other value sealed with `MCP_SESSION_SECRET` opens as a caller. */
const RUN_CALLER_KEY_INFO = 'frontmcp:background-run-caller:v1';

const IV_BYTES = 12;
const TAG_BYTES = 16;

const textEncoder = new TextEncoder();

function runCallerKey(): Uint8Array {
  const secret = secretFromEnv('MCP_SESSION_SECRET');
  if (!secret) {
    throw new SessionSecretRequiredError(
      'background runs, whose caller is sealed until the run starts: set MCP_SESSION_SECRET (openssl rand -hex 32)',
    );
  }
  return hkdfSha256(textEncoder.encode(secret), new Uint8Array(), textEncoder.encode(RUN_CALLER_KEY_INFO), 32);
}

/** Seals `caller` (a JSON value) for the run that `boundTo` names: it opens with the same `boundTo` only. */
export function sealRunCaller(caller: unknown, boundTo: string): string {
  const iv = randomBytes(IV_BYTES);
  const plaintext = textEncoder.encode(JSON.stringify(caller));
  const { ciphertext, tag } = encryptAesGcm(runCallerKey(), plaintext, iv, textEncoder.encode(boundTo));
  const sealed = new Uint8Array(IV_BYTES + TAG_BYTES + ciphertext.length);
  sealed.set(iv, 0);
  sealed.set(tag, IV_BYTES);
  sealed.set(ciphertext, IV_BYTES + TAG_BYTES);
  return base64urlEncode(sealed);
}

/** What {@link sealRunCaller} sealed for `boundTo`; undefined for another run's, a changed one or another secret. */
export function openRunCaller(sealed: string, boundTo: string): unknown {
  const key = runCallerKey();
  try {
    const bytes = base64urlDecode(sealed);
    const iv = bytes.slice(0, IV_BYTES);
    const tag = bytes.slice(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = bytes.slice(IV_BYTES + TAG_BYTES);
    const plaintext = decryptAesGcm(key, ciphertext, iv, tag, textEncoder.encode(boundTo));
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return undefined;
  }
}
