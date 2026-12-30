/**
 * AES-256-GCM sealing of the values browser storage adapters keep at rest, under 32 key bytes or a WebCrypto key.
 */

import { base64urlDecode, base64urlEncode, decryptAesGcm, encryptAesGcm, randomBytes } from '../../crypto';

/** A key for values at rest: 32 bytes, or a WebCrypto AES-GCM key, such as a non-extractable one. */
export type AtRestKey = Uint8Array | CryptoKey;

/** A value encrypted at rest, as stored in a record's `_enc` field. */
export interface SealedValue {
  alg: 'A256GCM';
  iv: string;
  tag: string;
  data: string;
}

const AES_GCM_TAG_BYTES = 16;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Throws for a byte key that is not 32 bytes long. */
export function assertAtRestKey(key: AtRestKey | undefined): void {
  if (key instanceof Uint8Array && key.length !== 32) {
    throw new Error(`encryptionKey must be exactly 32 bytes, got ${key.length}`);
  }
}

/** The bytes in an `ArrayBuffer` of their own, as WebCrypto takes them. */
function toBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

function webCryptoGcmParams(iv: Uint8Array, additionalData: Uint8Array | undefined): AesGcmParams {
  return additionalData
    ? { name: 'AES-GCM', iv: toBuffer(iv), additionalData: toBuffer(additionalData) }
    : { name: 'AES-GCM', iv: toBuffer(iv) };
}

/** `value` encrypted under `key`, authenticating `additionalData` when given. */
export async function sealValue(key: AtRestKey, value: string, additionalData?: Uint8Array): Promise<SealedValue> {
  const iv = randomBytes(12);
  const plainBytes = encoder.encode(value);
  let ciphertext: Uint8Array;
  let tag: Uint8Array;
  if (key instanceof Uint8Array) {
    ({ ciphertext, tag } = encryptAesGcm(key, plainBytes, iv, additionalData));
  } else {
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(webCryptoGcmParams(iv, additionalData), key, toBuffer(plainBytes)),
    );
    ciphertext = sealed.slice(0, -AES_GCM_TAG_BYTES);
    tag = sealed.slice(-AES_GCM_TAG_BYTES);
  }
  return { alg: 'A256GCM', iv: base64urlEncode(iv), tag: base64urlEncode(tag), data: base64urlEncode(ciphertext) };
}

/** The value `sealValue` encrypted; throws when `key` or `additionalData` doesn't match. */
export async function openSealedValue(
  key: AtRestKey,
  sealed: SealedValue,
  additionalData?: Uint8Array,
): Promise<string> {
  const iv = base64urlDecode(sealed.iv);
  const tag = base64urlDecode(sealed.tag);
  const ciphertext = base64urlDecode(sealed.data);
  if (key instanceof Uint8Array) {
    return decoder.decode(decryptAesGcm(key, ciphertext, iv, tag, additionalData));
  }
  const joined = new Uint8Array(ciphertext.length + tag.length);
  joined.set(ciphertext);
  joined.set(tag, ciphertext.length);
  return decoder.decode(
    new Uint8Array(await crypto.subtle.decrypt(webCryptoGcmParams(iv, additionalData), key, joined)),
  );
}
