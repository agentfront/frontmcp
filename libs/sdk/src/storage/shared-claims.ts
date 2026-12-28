import { randomUUID, StorageNotSupportedError, StorageOperationError, type NamespacedStorage } from '@frontmcp/utils';

import { outlasts } from '../provider/provider.lifecycle';

/** How long a request waits for the store to answer its claim. */
export const CLAIM_TIMEOUT_MS = 5_000;

export type ClaimStorage = Pick<NamespacedStorage, 'get' | 'set' | 'setIfAbsent'>;

/**
 * Opens the store every instance of the server claims in, connected; called on the first claim. `signal` aborts
 * when that took too long and the next claim opens it anew: what still opens after that is closed.
 */
export type OpenClaimStorage = (signal: AbortSignal) => Promise<ClaimStorage>;

/** A store being opened, or open. */
interface OpenedClaimStorage {
  storage: Promise<ClaimStorage>;
  abort: AbortController;
}

/** Keys that one request only can take, whichever instance of the server it reaches. */
export class SharedClaims {
  private opened?: OpenedClaimStorage;

  constructor(private readonly open: OpenClaimStorage) {}

  /**
   * Whether this call took `key`, which no other can for `ttlSeconds`: one write that succeeds for one caller only.
   * Throws when the store fails, or does not answer within {@link CLAIM_TIMEOUT_MS}.
   */
  async take(key: string, ttlSeconds: number): Promise<boolean> {
    const opening = this.openedStorage();
    let open = false;
    let taken = false;
    const taking = async () => {
      const storage = await opening.storage;
      open = true;
      taken = await takeIn(storage, key, ttlSeconds);
    };
    if (await outlasts(taking, CLAIM_TIMEOUT_MS)) {
      // It may never open, so the next claim opens it anew
      if (!open) this.giveUp(opening);
      throw new StorageOperationError('setIfAbsent', key, `no answer within ${CLAIM_TIMEOUT_MS} ms`);
    }
    return taken;
  }

  /** The store, opened once; an open that failed or took too long is tried again on the next claim. */
  private openedStorage(): OpenedClaimStorage {
    if (this.opened) return this.opened;
    const abort = new AbortController();
    const opening: OpenedClaimStorage = { storage: this.open(abort.signal), abort };
    opening.storage.catch(() => this.giveUp(opening));
    this.opened = opening;
    return opening;
  }

  private giveUp(opening: OpenedClaimStorage): void {
    opening.abort.abort();
    if (this.opened === opening) this.opened = undefined;
  }
}

async function takeIn(storage: ClaimStorage, key: string, ttlSeconds: number): Promise<boolean> {
  const token = randomUUID();
  try {
    if (await storage.setIfAbsent(key, token, { ttlSeconds })) return true;
  } catch (error) {
    if (!(error instanceof StorageNotSupportedError)) throw error;
    await storage.set(key, token, { ifNotExists: true, ttlSeconds });
  }
  // A client that lost the store's answer sends the claim again, and then finds its own token there
  return (await storage.get(key)) === token;
}
