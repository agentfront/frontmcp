/** Stand-ins for a Worker's D1 database and Durable Object store, kept in memory: servers given one share its keys. */
import { DatabaseSync } from 'node:sqlite';

import {
  DurableObjectStorageAdapter,
  serveDurableObjectStorageCall,
  type CloudflareD1Database,
  type CloudflareD1PreparedStatement,
  type CloudflareDurableObjectNamespace,
} from '@frontmcp/utils';

/** A D1 database that runs its SQL on SQLite, as D1 does. */
export function createTestD1Database(): CloudflareD1Database {
  const db = new DatabaseSync(':memory:');
  const prepared = (sql: string, values: unknown[] = []): CloudflareD1PreparedStatement => {
    const rows = () => db.prepare(sql).all(...(values as never[]));
    return {
      bind: (...next) => prepared(sql, next),
      first: async <Row>() => (rows()[0] as Row | undefined) ?? null,
      all: async <Row>() => ({ results: rows() as Row[] }),
      run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...(values as never[])).changes) } }),
    };
  };
  return {
    prepare: (sql) => prepared(sql),
    batch: async (statements) => Promise.all(statements.map((statement) => statement.all())),
  };
}

/** A Durable Object namespace whose one instance is `@frontmcp/edge`'s `StorageDurableObject`. */
export function createTestDurableObjectNamespace(): CloudflareDurableObjectNamespace {
  const rows = new Map<string, unknown>();
  const adapter = new DurableObjectStorageAdapter({
    get: async (key) => rows.get(key),
    put: async (key, value) => void rows.set(key, value),
    delete: async (key) => rows.delete(key),
    list: async () => new Map(rows),
  });
  return {
    idFromName: (name) => name,
    get: () => ({ fetch: (request) => serveDurableObjectStorageCall(adapter, request) }),
  };
}

/** The `env` of a Worker with both stores under their default bindings. */
export function createTestWorkerBindings(): Record<string, unknown> {
  return { FRONTMCP_DB: createTestD1Database(), FRONTMCP_STORE: createTestDurableObjectNamespace() };
}
