/**
 * The keys an AuthProvidersVault encrypts credentials with: the first encrypts, and every one decrypts.
 */

import {
  base64urlDecode,
  base64urlEncode,
  decryptAesGcm,
  encryptAesGcm,
  hkdfSha256,
  randomBytes,
  sha256Hex,
} from '@frontmcp/utils';

import { AuthInvalidInputError } from '../errors/auth-internal.errors';
import type { AuthProvidersVaultKey } from './auth-providers.types';

const ENCRYPTION_KEY_INFO = new TextEncoder().encode('frontmcp-auth-providers-vault-v1');
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** The key id of every credential written before key rings, whichever secret encrypted it. */
export const LEGACY_CREDENTIAL_KID = 'authproviders-v1';

/** Where a key ring's secrets come from: `keys` when given, else `pepper` (or a random key) and `previousPeppers`. */
export interface CredentialKeyRingOptions {
  pepper?: string;
  previousPeppers?: string[];
  keys?: AuthProvidersVaultKey[];
}

interface RingKey {
  kid: string;
  key: Uint8Array;
}

interface SealedValue {
  alg: 'A256GCM';
  kid: string;
  iv: string;
  tag: string;
  data: string;
}

/** A value a ring opened, and whether the key that opened it is the one the ring encrypts with. */
export interface OpenedValue<T> {
  value: T;
  current: boolean;
}

function encryptionKeyFrom(secret: string): Uint8Array {
  return hkdfSha256(textEncoder.encode(secret), new Uint8Array(0), ENCRYPTION_KEY_INFO, 32);
}

function kidOf(key: Uint8Array): string {
  return `ap-${sha256Hex(key).slice(0, 16)}`;
}

function isSealedValue(value: unknown): value is SealedValue {
  const sealed = value as Partial<SealedValue> | null;
  return (
    typeof sealed === 'object' &&
    sealed !== null &&
    sealed.alg === 'A256GCM' &&
    typeof sealed.kid === 'string' &&
    typeof sealed.iv === 'string' &&
    typeof sealed.tag === 'string' &&
    typeof sealed.data === 'string'
  );
}

/**
 * Encrypts with its first key, under that key's id, and decrypts with the key a value names. A value under
 * {@link LEGACY_CREDENTIAL_KID} is tried with every key. With one secret and no previous ones, values are still
 * written under the legacy id, so instances of an earlier release on the same store keep reading them.
 */
export class CredentialKeyRing {
  private readonly active: RingKey;
  private readonly writeKid: string;
  private readonly keysByKid: Map<string, Uint8Array>;
  private readonly allKeys: Uint8Array[];

  constructor({ pepper, previousPeppers = [], keys }: CredentialKeyRingOptions = {}) {
    const ring = keys?.length ? keys.map(ringKeyOf) : ringOf(pepper, previousPeppers);
    this.active = ring[0];
    this.writeKid = keys?.length || previousPeppers.length > 0 ? this.active.kid : LEGACY_CREDENTIAL_KID;
    this.keysByKid = new Map();
    for (const { kid, key } of ring) {
      const known = this.keysByKid.get(kid);
      if (known && sha256Hex(known) !== sha256Hex(key)) {
        throw new AuthInvalidInputError(`authProvidersVault.keys lists the kid "${kid}" for two different secrets`);
      }
      if (!known) this.keysByKid.set(kid, key);
      // A key named by its own kid still reads what it wrote under the derived one
      if (!this.keysByKid.has(kidOf(key))) this.keysByKid.set(kidOf(key), key);
    }
    this.allKeys = [...new Set(this.keysByKid.values())];
  }

  /** Encrypt a value with the first key. */
  seal(value: unknown): string {
    const iv = randomBytes(12);
    const { ciphertext, tag } = encryptAesGcm(this.active.key, textEncoder.encode(JSON.stringify(value)), iv);
    const sealed: SealedValue = {
      alg: 'A256GCM',
      kid: this.writeKid,
      iv: base64urlEncode(iv),
      tag: base64urlEncode(tag),
      data: base64urlEncode(ciphertext),
    };
    return JSON.stringify(sealed);
  }

  /** Decrypt a sealed value, or undefined when it isn't one or none of the keys decrypts it. */
  open<T>(raw: string): OpenedValue<T> | undefined {
    let sealed: unknown;
    try {
      sealed = JSON.parse(raw);
    } catch {
      return undefined;
    }
    if (!isSealedValue(sealed)) return undefined;
    const named = this.keysByKid.get(sealed.kid);
    const candidates = sealed.kid === LEGACY_CREDENTIAL_KID ? this.allKeys : named ? [named] : [];
    for (const key of candidates) {
      try {
        const plaintext = decryptAesGcm(
          key,
          base64urlDecode(sealed.data),
          base64urlDecode(sealed.iv),
          base64urlDecode(sealed.tag),
        );
        return { value: JSON.parse(textDecoder.decode(plaintext)) as T, current: key === this.active.key };
      } catch {
        // Another key of the ring may have written it
      }
    }
    return undefined;
  }
}

function ringKeyOf({ kid, secret }: AuthProvidersVaultKey): RingKey {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new AuthInvalidInputError('Every authProvidersVault.keys entry needs a non-empty secret');
  }
  const key = encryptionKeyFrom(secret);
  return { kid: kid || kidOf(key), key };
}

function ringOf(pepper: string | undefined, previousPeppers: string[]): RingKey[] {
  if (previousPeppers.length > 0 && !pepper) {
    // A random active key would re-encrypt what the previous secrets open, and a restart could not read it again
    throw new AuthInvalidInputError(
      'VAULT_SECRET_PREVIOUS needs a current secret: set VAULT_SECRET (or JWT_SECRET) to the secret to encrypt with',
    );
  }
  const activeKey = pepper ? encryptionKeyFrom(pepper) : randomBytes(32);
  return [{ kid: kidOf(activeKey), key: activeKey }, ...previousPeppers.map((secret) => ringKeyOf({ secret }))];
}
