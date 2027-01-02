import { StorageNotSupportedError } from './errors';
import type { StorageAdapter } from './types';

/**
 * What a store does with an encrypted value that an earlier version wrote. Such a value is not bound to the place it is
 * stored in, so nothing tells whether it was written there.
 * - `'refuse'`: it does not open.
 * - `'rewrite'`: it opens once and is stored again bound to its place. For the first start after an upgrade.
 */
export type EarlierValues = 'refuse' | 'rewrite';

/** What every store does without the option. */
export const DEFAULT_EARLIER_VALUES: EarlierValues = 'refuse';

/** Where a store says what it refused or rewrote. */
export interface EarlierValuesLogger {
  warn(message: string): void;
}

/** What a storage needs to have its values rewritten on read. */
export type RewritableStorage = Pick<StorageAdapter, 'get' | 'set' | 'ttl' | 'setIfEquals'>;

/** One store's answer to the values of earlier versions: its `earlierValues` option, and the lines it logs about them. */
export class EarlierValuesPolicy {
  private readonly mode: EarlierValues;
  private refusalSaid = false;
  private rewritten = 0;

  constructor(
    private readonly store: string,
    /** How the option is written for this store, such as `encryption.earlierValues`. */
    private readonly option: string,
    mode: EarlierValues | undefined,
    private readonly logger: EarlierValuesLogger = console,
    /** What becomes of a refused value when its place is written again. */
    private readonly whenStoredAgain = 'Without it, a value that is stored again, such as the credential of an ' +
      'account that is connected again, replaces it for good.',
  ) {
    this.mode = mode ?? DEFAULT_EARLIER_VALUES;
  }

  get rewrites(): boolean {
    return this.mode === 'rewrite';
  }

  /** Why a value of an earlier version does not open, and what to do about it. */
  get refusal(): string {
    return (
      `${this.store}: a stored value was written by an earlier version, which did not bind it to its place, and is ` +
      `not opened. To keep the values of earlier versions, set ${this.option}: 'rewrite' until they are rewritten. ` +
      this.whenStoredAgain
    );
  }

  /** Logs the refusal, once per store. */
  warnOfRefusal(): void {
    if (this.refusalSaid) return;
    this.refusalSaid = true;
    this.logger.warn(this.refusal);
  }

  /** Logs how many values of earlier versions a start found and rewrote. */
  logConversion(rewritten: number, unreadable: number): void {
    if (rewritten + unreadable === 0) return;
    const left = unreadable > 0 ? `; ${unreadable} did not open with the secret and were left as they are` : '';
    this.logger.warn(`${this.store}: rewrote ${rewritten} values of an earlier version${left}. ${this.whenDone}`);
  }

  /**
   * Stores the bound form of a value in place of `raw`, the one that was read. A storage that fails to write it is
   * reported, and the read goes on.
   *
   * @returns False when the storage failed; a value that changed meanwhile is no failure
   */
  async rewrite(storage: RewritableStorage, key: string, raw: string, bound: string): Promise<boolean> {
    try {
      if (await replaceStoredValue(storage, key, raw, bound)) this.countRewrite();
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(`${this.store}: a value of an earlier version was read, but not rewritten: ${reason}`);
      return false;
    }
  }

  /** Counts a value rewritten on read, and logs the count at 1, 10, 100 and so on. */
  countRewrite(): void {
    this.rewritten++;
    if (!Number.isInteger(Math.log10(this.rewritten))) return;
    this.logger.warn(
      `${this.store}: rewrote ${this.rewritten} value(s) of an earlier version so far. ${this.whenDone}`,
    );
  }

  private get whenDone(): string {
    return `Remove ${this.option}: 'rewrite' once they are rewritten.`;
  }
}

/**
 * Stores `value` in place of `expected`, for the time it has left, unless it changed or was removed meanwhile.
 * A storage without compare-and-set compares and writes in two steps.
 *
 * @returns Whether it was stored
 */
async function replaceStoredValue(
  storage: RewritableStorage,
  key: string,
  expected: string,
  value: string,
): Promise<boolean> {
  const ttlSeconds = await storage.ttl(key);
  // Null: removed meanwhile. 0: in its last second, and a write without a time to live would keep it
  if (ttlSeconds === null || ttlSeconds === 0) return false;
  const options = ttlSeconds > 0 ? { ttlSeconds } : undefined;
  if (storage.setIfEquals) {
    try {
      return await storage.setIfEquals(key, expected, value, options);
    } catch (error) {
      if (!(error instanceof StorageNotSupportedError)) throw error;
    }
  }
  if ((await storage.get(key)) !== expected) return false;
  await storage.set(key, value, options);
  return true;
}
