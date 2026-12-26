/** What {@link StoreOutages.attempt} answers for a store call that failed. */
export const STORE_FAILED = Symbol('store failed');

/**
 * What the plugin uses the store for: to read whether entries were invalidated, to look an entry up, to store or drop
 * one, to share a running call, and to invalidate entries after a write or a credential change. Each has outages of its
 * own, since a store can refuse one command and take another.
 */
export type StoreUse = 'generations' | 'read' | 'write' | 'share' | 'renewal' | 'credentials';

const WARNINGS: Readonly<Record<StoreUse, string>> = {
  generations:
    'CachePlugin cannot read from its store whether entries were invalidated: calls of cached tools run the tool, and ' +
    'store nothing, until it answers',
  read: 'CachePlugin cannot read its store: calls of cached tools run the tool, and store nothing, until it answers',
  write: 'CachePlugin cannot write to its store: calls keep their results, which are not cached, until it answers',
  share: 'CachePlugin cannot lock in its store: identical calls that run together each run the tool, until it answers',
  renewal:
    'CachePlugin cannot invalidate the entries a write names: this instance skips them, and tries again on a later ' +
    'lookup, until it can',
  credentials:
    'CachePlugin cannot invalidate the entries of callers whose authProviders credentials changed: it skips the cache ' +
    'for them until it can',
};

/** The least time between two log lines about the same kind of failure. */
const TOLD_EVERY_MS = 60_000;

/** How long lookups leave a renewal alone after one of them tried it in vain. */
const RETRY_PAUSE_MS = 5_000;

/** What Upstash's client writes after the reason: the command it sent, or the answer it can't read. */
const DETAILS = [/, command was: [^]*$/, /(?<=^Unable to parse response body): [^]*$/];

/** A store's error with its reason alone, which is what a log line needs. */
export function reasonOf(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const reason = DETAILS.reduce((text, details) => text.replace(details, ''), error.message);
  if (reason === error.message) return error;
  const cut = new Error(reason);
  cut.name = error.name;
  return cut;
}

/** Tells of a failure once per outage, and at most once a minute, so one that comes and goes doesn't fill the log. */
export class OutageLog<Kind extends string> {
  /** The kinds told of since they last worked. */
  private readonly told = new Set<Kind>();
  private readonly toldAt = new Map<Kind, number>();

  failed(kind: Kind, tell: () => void): void {
    if (this.told.has(kind) || Date.now() - (this.toldAt.get(kind) ?? -Infinity) < TOLD_EVERY_MS) return;
    this.told.add(kind);
    this.toldAt.set(kind, Date.now());
    tell();
  }

  worked(kind: Kind): void {
    this.told.delete(kind);
  }
}

/** Runs the store calls of a tool call, so that a store that fails costs the call its cache and never its answer. */
export class StoreOutages {
  private readonly log = new OutageLog<StoreUse>();

  constructor(private readonly warn: (message: string, details: { error: string }) => void) {}

  /** What `work` answers, or {@link STORE_FAILED} when it rejects. */
  async attempt<Answer>(use: StoreUse, work: () => Promise<Answer>): Promise<Answer | typeof STORE_FAILED> {
    try {
      const answer = await work();
      this.worked(use);
      return answer;
    } catch (error) {
      this.failed(use, error);
      return STORE_FAILED;
    }
  }

  worked(use: StoreUse): void {
    this.log.worked(use);
  }

  failed(use: StoreUse, error: unknown): void {
    this.log.failed(use, () => {
      const reason = reasonOf(error);
      this.warn(WARNINGS[use], { error: reason instanceof Error ? reason.message : String(reason) });
    });
  }
}

/**
 * Lets one lookup at a time try a pending renewal, and after a try that failed none for a while: each try can take as
 * long as the store's client takes to give up.
 */
export class PausedRetry {
  private trying = false;
  private pausedUntil = 0;

  /** Whether `work` succeeded, or undefined when it isn't this lookup's turn to try. */
  async attempt(work: () => Promise<boolean>): Promise<boolean | undefined> {
    if (this.trying || Date.now() < this.pausedUntil) return undefined;
    this.trying = true;
    try {
      const succeeded = await work();
      if (!succeeded) this.pausedUntil = Date.now() + RETRY_PAUSE_MS;
      return succeeded;
    } finally {
      this.trying = false;
    }
  }
}
