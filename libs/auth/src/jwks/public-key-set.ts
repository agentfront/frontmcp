import type { JSONWebKeySet, JWK } from '../common/jwt.types';

/** The members of a JWK that say nothing of a private or a symmetric key (RFC 7517, 7518 and 8037). */
const PUBLISHED_MEMBERS: ReadonlyArray<keyof JWK> = [
  'kty',
  'use',
  'key_ops',
  'alg',
  'kid',
  'ext',
  'x5u',
  'x5c',
  'x5t',
  'x5t#S256',
  'crv',
  'x',
  'y',
  'n',
  'e',
  'pub',
];
const PRIVATE_MEMBERS: ReadonlyArray<keyof JWK> = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'priv'];

/** Whether a key is, or holds, one that signs: a private key or a symmetric one. */
export function holdsSecretKey(key: JWK): boolean {
  return key.kty === 'oct' || PRIVATE_MEMBERS.some((member) => key[member] !== undefined);
}

/** A key set as a server publishes it: the public members of its keys, without symmetric ones. */
export function publicKeySetOf({ keys }: JSONWebKeySet): JSONWebKeySet {
  return {
    keys: keys
      .filter((key) => key.kty !== 'oct')
      .map((key) => Object.fromEntries(Object.entries(key).filter(([member]) => isPublished(member))) as JWK),
  };
}

function isPublished(member: string): boolean {
  return (PUBLISHED_MEMBERS as readonly string[]).includes(member);
}
