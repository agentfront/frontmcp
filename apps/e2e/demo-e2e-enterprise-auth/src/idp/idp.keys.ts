import { randomUUID } from 'node:crypto';

import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JSONWebKeySet, type JWK } from 'jose';

interface SigningKey {
  privateKey: CryptoKey;
  publicJwk: JWK;
}

/** The provider's signing keys: the newest one signs, and every one in `keys` is published. */
export class IdpKeys {
  private keys: SigningKey[] = [];

  private constructor(private readonly alg: string) {}

  static async create(alg: string): Promise<IdpKeys> {
    const keys = new IdpKeys(alg);
    await keys.rotate();
    return keys;
  }

  /** Sign with a new key from now on. The old ones stay published unless `dropOld` is set. */
  async rotate(dropOld = false): Promise<void> {
    const next = await newKey(this.alg);
    this.keys = dropOld ? [next] : [...this.keys, next];
  }

  published(): JSONWebKeySet {
    return { keys: this.keys.map((key) => key.publicJwk) };
  }

  sign(typ: string, claims: Record<string, unknown>): Promise<string> {
    return signWith(this.keys[this.keys.length - 1], this.alg, typ, claims);
  }

  /** Signed with a key that is never published, under the `kid` of the one that is. */
  async signWithUnknownKey(typ: string, claims: Record<string, unknown>): Promise<string> {
    const { privateKey } = await newKey(this.alg);
    return signWith({ privateKey, publicJwk: this.keys[this.keys.length - 1].publicJwk }, this.alg, typ, claims);
  }
}

async function newKey(alg: string): Promise<SigningKey> {
  const pair = await generateKeyPair(alg);
  const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: randomUUID(), alg, use: 'sig' };
  return { privateKey: pair.privateKey, publicJwk };
}

function signWith(key: SigningKey, alg: string, typ: string, claims: Record<string, unknown>): Promise<string> {
  return new SignJWT(claims).setProtectedHeader({ alg, kid: key.publicJwk.kid, typ }).sign(key.privateKey);
}
