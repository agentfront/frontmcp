import { hmacSha256, randomUUID, timingSafeEqual, type StorageAdapter } from '@frontmcp/utils';

/** Where the single use and the attempts of connect links are recorded, for every instance that shares it. */
export interface ConnectLinkClaims {
  /** Take `key` for `ttlMs` unless it is taken: true when this call took it, false when it was taken or can't be. */
  claimOnce(key: string, ttlMs: number): Promise<boolean>;
  /** Whether `key` is taken; true when that can't be read. */
  isClaimed(key: string): Promise<boolean>;
}

/** How many values one connect link takes before it stops working. */
export const CONNECT_LINK_MAX_ATTEMPTS = 5;

/** Why a connect link is refused: it connected a credential already, took its last value, or expired. */
export type ConnectLinkRefusal = 'used' | 'exhausted' | 'expired';

/** The parts of a signed connect link its use is recorded by. */
export interface ConnectLinkRef {
  jti: string;
  /** Absolute expiry, epoch milliseconds. */
  exp: number;
}

/**
 * The single use and the attempts of connect links: each link connects a credential once, and takes at most
 * {@link CONNECT_LINK_MAX_ATTEMPTS} values, recorded in {@link ConnectLinkClaims} under `prefix`.
 */
export class ConnectLinkGuard {
  constructor(
    private readonly claims: ConnectLinkClaims,
    private readonly prefix: string,
  ) {}

  /** Before a submitted value is checked: takes one of the link's attempts, or says why the link is refused. */
  async admit(link: ConnectLinkRef): Promise<ConnectLinkRefusal | undefined> {
    if (Date.now() >= link.exp) return 'expired';
    if (await this.claims.isClaimed(this.useKey(link))) return 'used';
    for (let attempt = 1; attempt <= CONNECT_LINK_MAX_ATTEMPTS; attempt++) {
      if (await this.claims.claimOnce(`${this.prefix}-attempt:${link.jti}:${attempt}`, ttlOf(link))) return undefined;
    }
    return 'exhausted';
  }

  /**
   * Once a value was accepted, just before what it gives is kept: uses the link up, or says why it can't be, when it
   * expired meanwhile or another submission used it first.
   */
  async redeem(link: ConnectLinkRef): Promise<ConnectLinkRefusal | undefined> {
    if (Date.now() >= link.exp) return 'expired';
    if (!(await this.claims.claimOnce(this.useKey(link), ttlOf(link)))) return 'used';
    return Date.now() >= link.exp ? 'expired' : undefined;
  }

  private useKey(link: ConnectLinkRef): string {
    return `${this.prefix}-link:${link.jti}`;
  }
}

/** {@link ConnectLinkClaims} on a store: a conditional write read back. A store error counts as taken. */
export function storageConnectLinkClaims(
  storage: StorageAdapter,
  onError: (error: unknown) => void = () => undefined,
): ConnectLinkClaims {
  return {
    async claimOnce(key, ttlMs) {
      const nonce = randomUUID();
      try {
        await storage.set(key, nonce, { ifNotExists: true, ttlSeconds: Math.max(1, Math.ceil(ttlMs / 1000)) });
        return (await storage.get(key)) === nonce;
      } catch (error) {
        onError(error);
        return false;
      }
    },
    async isClaimed(key) {
      try {
        return (await storage.get(key)) !== null;
      } catch (error) {
        onError(error);
        return true;
      }
    },
  };
}

function ttlOf(link: ConnectLinkRef): number {
  return Math.max(1_000, link.exp - Date.now());
}

const CONFIRMATION_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CONFIRMATION_CODE_LENGTH = 8;

/**
 * The confirmation code of the connect link `jti`: eight Crockford base32 characters (`ABCD-EFGH`), derived from the
 * link with `secret`, so only this server can tell it, and only the client that shows the link's URL elicitation does.
 */
export function connectConfirmationCode(secret: string, jti: string): string {
  const encoder = new TextEncoder();
  const digest = hmacSha256(encoder.encode(secret), encoder.encode(`connect-confirmation:${jti}`));
  let code = '';
  for (let index = 0; index < CONFIRMATION_CODE_LENGTH; index++) {
    code += CONFIRMATION_CODE_ALPHABET[digest[index] % CONFIRMATION_CODE_ALPHABET.length];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Whether `entered` is the confirmation code of the connect link `jti`, ignoring case, spaces and dashes. */
export function confirmationCodeMatches(secret: string, jti: string, entered: string): boolean {
  const encoder = new TextEncoder();
  const expected = encoder.encode(normalizedCode(connectConfirmationCode(secret, jti)));
  const actual = encoder.encode(normalizedCode(entered));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function normalizedCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}
