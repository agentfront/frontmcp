/**
 * What the Durable Object of a session keeps in its storage, for the instance that Cloudflare starts after it evicted
 * the one before: the caller that owns the session, the state the SDK restores it from, and when it expires. An alarm
 * deletes all of it once the session has not been used for `transport.sessions.idleTimeoutMs`.
 */
import type { buildPersistentWebStandardMcp } from '@frontmcp/sdk';

type SessionOptions = Parameters<typeof buildPersistentWebStandardMcp>[1];
type SessionOwnerStore = NonNullable<SessionOptions['owner']>;
type SessionStateStore = NonNullable<SessionOptions['state']>;

/** Minimal structural view of a Durable Object's `state.storage`. */
export interface DurableObjectStorageLike {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteAll(): Promise<void>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/** Storage key of the caller that owns the session (see the `http:request` flow's owner check). */
const SESSION_OWNER_KEY = 'frontmcp:session-owner';

/** Storage key of the session's state, in the SDK's own format. */
const SESSION_STATE_KEY = 'frontmcp:session-state';

/** Storage key of the time the session expires, in epoch milliseconds. */
const SESSION_EXPIRES_AT_KEY = 'frontmcp:session-expires-at';

/** A stored owner: a caller key, `null` for a caller with no identity, `undefined` for none yet. */
function storedOwner(value: unknown): string | null | undefined {
  return typeof value === 'string' || value === null ? value : undefined;
}

export class SessionStorage {
  readonly #storage: DurableObjectStorageLike;
  #expiresAt: number | undefined;
  #idleTimeoutMs: number | undefined;
  #isGone = false;

  constructor(storage: DurableObjectStorageLike) {
    this.#storage = storage;
  }

  /**
   * The session's owner and state as the instance before this one kept them. An object without an owner holds no
   * session, unless this request opens it: its session ended or expired.
   */
  async load(opensSession: boolean): Promise<{ owner: SessionOwnerStore; state: SessionStateStore }> {
    const storage = this.#storage;
    const [owner, state, expiresAt] = await Promise.all([
      storage.get(SESSION_OWNER_KEY).then(storedOwner),
      storage.get(SESSION_STATE_KEY),
      storage.get(SESSION_EXPIRES_AT_KEY),
    ]);
    this.#expiresAt = typeof expiresAt === 'number' ? expiresAt : undefined;
    this.#isGone = owner === undefined && !opensSession;
    if (this.#expiresAt !== undefined && this.#expiresAt <= Date.now()) await this.#forget();

    const isGone = () => this.#isGone;
    return {
      owner: { initial: owner, save: (callerKey) => this.#put(SESSION_OWNER_KEY, callerKey) },
      state: {
        initial: typeof state === 'string' ? state : undefined,
        get isGone() {
          return isGone();
        },
        save: (newState) => this.#put(SESSION_STATE_KEY, newState),
        renew: (idleTimeoutMs) => this.#renew(idleTimeoutMs),
        forget: () => this.#forget(),
      },
    };
  }

  /** Called by the object's alarm: forgets a session past its time, or sets the next alarm. */
  async endIfIdle(hasOpenStreams: boolean): Promise<void> {
    if (hasOpenStreams) return this.#countIdleTimeFromNow();
    const expiresAt = await this.#storage.get(SESSION_EXPIRES_AT_KEY);
    if (typeof expiresAt !== 'number') return;
    if (Date.now() < expiresAt) await this.#storage.setAlarm(expiresAt);
    else await this.#forget();
  }

  async #put(key: string, value: string | null): Promise<void> {
    if (!this.#isGone) await this.#storage.put(key, value);
  }

  async #renew(idleTimeoutMs: number | undefined): Promise<void> {
    if (this.#isGone) return;
    this.#idleTimeoutMs = idleTimeoutMs;
    const remainingMs = (this.#expiresAt ?? 0) - Date.now();
    if (idleTimeoutMs === undefined || remainingMs < idleTimeoutMs) await this.#countIdleTimeFromNow();
  }

  /**
   * Half the idle timeout is added, so that not every request writes. The alarm comes after that half: it counts anew
   * while a stream is open, so the session also lasts for the whole timeout once the stream closed.
   */
  async #countIdleTimeFromNow(): Promise<void> {
    const idleTimeoutMs = this.#idleTimeoutMs;
    if (idleTimeoutMs === undefined) {
      if (this.#expiresAt === undefined) return;
      this.#expiresAt = undefined;
      await Promise.all([this.#storage.delete(SESSION_EXPIRES_AT_KEY), this.#storage.deleteAlarm()]);
      return;
    }
    const nextLookAt = Date.now() + Math.ceil(idleTimeoutMs / 2);
    this.#expiresAt = nextLookAt + idleTimeoutMs;
    await Promise.all([this.#storage.put(SESSION_EXPIRES_AT_KEY, this.#expiresAt), this.#storage.setAlarm(nextLookAt)]);
  }

  async #forget(): Promise<void> {
    this.#isGone = true;
    await Promise.all([this.#storage.deleteAlarm(), this.#storage.deleteAll()]);
  }
}
