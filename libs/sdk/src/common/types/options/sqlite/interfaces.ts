// common/types/options/sqlite/interfaces.ts
// Explicit TypeScript interfaces for SQLite configuration

/**
 * SQLite storage configuration options.
 */
export interface SqliteOptionsInterface {
  /**
   * Path to the .sqlite database file. Optional — when omitted the SDK
   * resolves a default at startup (see `resolveDefaultSqlitePath`):
   *   - dev + node + non-CLI → `<projectRoot>/dist/sessions.sqlite`
   *   - prod OR CLI mode    → `~/.{info.name}/sessions.sqlite`
   */
  path?: string;

  /**
   * Encryption configuration for at-rest encryption of values.
   */
  encryption?: {
    /** Secret key material for AES-256-GCM encryption via HKDF-SHA256 */
    secret: string;

    /**
     * What to do with a value that a version before 2.0.0 wrote, which is not bound to its row: `'refuse'` does not open
     * it, `'rewrite'` binds every such value of the file to the row it is in when the store opens, and refuses the ones
     * written later. Set `'rewrite'` for the first start after an upgrade only.
     * @default 'refuse'
     */
    earlierValues?: 'refuse' | 'rewrite';
  };

  /**
   * Interval in milliseconds for purging expired keys.
   * @default 60000
   */
  ttlCleanupIntervalMs?: number;

  /**
   * Enable WAL mode for better read concurrency.
   * @default true
   */
  walMode?: boolean;

  /**
   * Milliseconds a connection waits for a lock held by another process (or
   * another FrontMCP instance sharing the file) before the write fails with
   * `SQLITE_BUSY`. Applies to every store built from this block — sessions,
   * elicitation, tasks and the event store.
   * @default 5000
   */
  busyTimeoutMs?: number;
}
