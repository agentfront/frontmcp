/**
 * SQLite Storage Options
 *
 * Configuration types and Zod schema for SQLite-based storage.
 */

import { z } from '@frontmcp/lazy-zod';
import type { EarlierValues } from '@frontmcp/utils';

/**
 * SQLite storage configuration options.
 */
export interface SqliteStorageOptions {
  /** Path to the .sqlite database file */
  path: string;

  /**
   * Encryption configuration for at-rest encryption of values.
   * Keys are stored in plaintext (needed for lookups), values are encrypted.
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
    earlierValues?: EarlierValues;
  };

  /**
   * Interval in milliseconds for purging expired keys.
   * @default 60000
   */
  ttlCleanupIntervalMs?: number;

  /**
   * Enable WAL (Write-Ahead Logging) mode for better read concurrency.
   * @default true
   */
  walMode?: boolean;

  /**
   * Milliseconds a connection waits for a lock held by another process before
   * failing with SQLITE_BUSY.
   * @default 5000
   */
  busyTimeoutMs?: number;
}

/**
 * Zod schema for SQLite storage configuration.
 */
export const sqliteStorageOptionsSchema = z.object({
  path: z.string().min(1),
  encryption: z
    .object({
      secret: z.string().min(1),
      earlierValues: z.enum(['refuse', 'rewrite']).optional(),
    })
    .optional(),
  ttlCleanupIntervalMs: z.number().int().nonnegative().optional().default(60000),
  walMode: z.boolean().optional().default(true),
  busyTimeoutMs: z.number().int().nonnegative().optional().default(5000),
});

/**
 * SQLite storage input type (before Zod defaults).
 */
export type SqliteStorageOptionsInput = z.input<typeof sqliteStorageOptionsSchema>;

/**
 * SQLite storage output type (after Zod defaults).
 */
export type SqliteStorageOptionsParsed = z.infer<typeof sqliteStorageOptionsSchema>;
