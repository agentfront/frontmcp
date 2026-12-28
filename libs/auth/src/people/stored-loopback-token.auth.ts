import { sha256, type StorageAdapter } from '@frontmcp/utils';

import {
  keptSession,
  LoopbackTokenAuth,
  newCode,
  newSecret,
  secretKey,
  type PeopleSession,
  type PeopleSessionIssue,
  type PeopleSignInCode,
} from './loopback-token.auth';
import { type PeopleAuthOptions } from './people-auth.options';

/** Where codes and sessions are kept; of two callers that `delete` one key at once, one is told it removed it. */
export type PeopleSignInStore = Pick<StorageAdapter, 'get' | 'set' | 'delete'>;

/**
 * {@link LoopbackTokenAuth} for a server whose instances have a memory of their own, as the isolates of a Cloudflare
 * Worker do: codes and sessions are kept in a store they share, so a code made at one signs a person in at another,
 * once. Each request waits for its own reads and writes only, since a Worker may cancel those of another. Failed
 * attempts are counted per instance.
 */
export class StoredLoopbackTokenAuth extends LoopbackTokenAuth {
  constructor(
    options: PeopleAuthOptions,
    private readonly store: PeopleSignInStore,
  ) {
    super(options);
  }

  /** Refused: only this instance would know the code. */
  override createCode(): never {
    throw new Error('Sign-in codes of this server are kept in its store: use await issueCode({ subject })');
  }

  override async issueCode(options: { subject?: string } = {}): Promise<PeopleSignInCode> {
    const { code, ...kept } = newCode(options, this.options.codeTtlMs);
    await this.write('code', code, kept);
    return { code, expiresAt: kept.expiresAt };
  }

  override async redeemCode(presented: string | undefined, client: string): Promise<PeopleSessionIssue> {
    const code = presented === undefined ? undefined : await this.takeCode(presented);
    if (!code) return this.refuse(client);
    this.failures.delete(client);
    const cookieValue = newSecret();
    const expiresAt = Date.now() + this.options.sessionTtlMs;
    await this.write('session', cookieValue, { ...code, expiresAt });
    return { ok: true, cookieValue, expiresAt };
  }

  override async findSession(presented: string | undefined): Promise<PeopleSession | undefined> {
    return presented ? this.find('session', presented) : undefined;
  }

  /** Refused: it could not wait for the store to end the session. */
  override endSession(): never {
    throw new Error('Sessions of this server are kept in its store: use await signOut(cookieValue)');
  }

  override async signOut(presented: string | undefined): Promise<void> {
    if (presented) await this.store.delete(secretKey('session', sha256(presented)));
  }

  private async takeCode(presented: string): Promise<PeopleSession | undefined> {
    const code = await this.find('code', presented);
    if (!code) return undefined;
    return (await this.store.delete(secretKey('code', sha256(presented)))) ? code : undefined;
  }

  private async find(purpose: 'code' | 'session', presented: string): Promise<PeopleSession | undefined> {
    const kept = keptSession(await this.store.get(secretKey(purpose, sha256(presented))));
    return kept && kept.expiresAt > Date.now() ? kept : undefined;
  }

  private async write(purpose: 'code' | 'session', secret: string, kept: PeopleSession): Promise<void> {
    const ttlSeconds = Math.max(1, Math.ceil((kept.expiresAt - Date.now()) / 1000));
    await this.store.set(secretKey(purpose, sha256(secret)), JSON.stringify(kept), { ttlSeconds });
  }
}
