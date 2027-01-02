import { EarlierValuesPolicy, type EarlierValuesLogger } from '@frontmcp/utils';

import { decryptValue, encryptValue, isBoundValue, type SqliteRowIdentity } from './encryption';
import { withBusyRetry } from './open-database';
import type { SqliteDatabase } from './sqlite-driver';
import type { SqliteStorageOptions } from './sqlite.options';

const ROWS_PER_TRANSACTION = 500;

/** A table of a store: the column it encrypts, and the columns its values are bound to. */
export interface EncryptedTable<Row> {
  table: string;
  column: string;
  /** The columns `identityOf` reads. */
  columns: string;
  identityOf(row: Row): SqliteRowIdentity;
}

interface StoredRow {
  row_number: number;
  stored: string;
}

/**
 * With `encryption.earlierValues: 'rewrite'`, binds every value of `table` that a version before 2.0.0 wrote to the row
 * it is in, when a store opens the file. Values that do not open with the secret stay as they are. A store reads
 * bound values only, so nothing written after this opens without its row.
 */
export function rewriteEarlierValues<Row>(
  db: SqliteDatabase,
  key: Uint8Array | null,
  options: SqliteStorageOptions,
  { table, column, columns, identityOf }: EncryptedTable<Row>,
  storeName: string,
  logger?: EarlierValuesLogger,
): void {
  const policy = new EarlierValuesPolicy(
    storeName,
    'encryption.earlierValues',
    options.encryption?.earlierValues,
    logger,
  );
  if (!key || !policy.rewrites) return;
  const page = db.prepare(
    `SELECT rowid AS row_number, ${column} AS stored, ${columns} FROM ${table} ` +
      `WHERE rowid > ? AND substr(${column}, 1, 3) <> 'v2:' ORDER BY rowid LIMIT ${ROWS_PER_TRANSACTION}`,
  );
  const replace = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
  let rewritten = 0;
  let unreadable = 0;
  let last = Number.MIN_SAFE_INTEGER;

  /** One page in one transaction, so other processes wait for no more than that. */
  const rewritePage = () => {
    const rows = page.all(last) as (Row & StoredRow)[];
    let bound = 0;
    for (const row of rows) {
      const value = openUnbound(key, row.stored);
      if (value === undefined) continue;
      replace.run(encryptValue(key, value, identityOf(row)), row.row_number);
      bound++;
    }
    return { rows, bound };
  };
  let isLastPage = false;
  while (!isLastPage) {
    // Counted once it is committed, since a busy commit runs the page again
    const { rows, bound } = withBusyRetry(() => db.transaction(rewritePage).immediate());
    rewritten += bound;
    unreadable += rows.length - bound;
    last = rows.at(-1)?.row_number ?? last;
    isLastPage = rows.length < ROWS_PER_TRANSACTION;
  }
  policy.logConversion(rewritten, unreadable);
}

function openUnbound(key: Uint8Array, stored: string): string | undefined {
  if (isBoundValue(stored)) return undefined;
  try {
    return decryptValue(key, stored);
  } catch {
    return undefined;
  }
}
