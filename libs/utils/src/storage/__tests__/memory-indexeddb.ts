/** An IndexedDB in memory with what the storage and key adapters use: open, and one request at a time on a store. */

type Listener = (() => void) | null;

class MemoryRequest<T> {
  onsuccess: Listener = null;
  onerror: Listener = null;
  onupgradeneeded: Listener = null;
  error: Error | null = null;
  result!: T;
}

interface StoreData {
  keyPath?: string;
  records: Map<string, unknown>;
}

function settle<T>(run: () => T, afterwards?: () => void): MemoryRequest<T> {
  const request = new MemoryRequest<T>();
  setTimeout(() => {
    try {
      request.result = run();
      request.onsuccess?.();
    } catch (error) {
      request.error = error as Error;
      request.onerror?.();
    }
    afterwards?.();
  }, 0);
  return request;
}

function objectStore({ keyPath, records }: StoreData, afterRequest: () => void) {
  const keyOf = (value: unknown, key?: string) =>
    keyPath ? String((value as Record<string, unknown>)[keyPath]) : String(key);
  const request = <T>(run: () => T) => settle(run, afterRequest);
  return {
    get: (key: string) => request(() => records.get(key)),
    getAll: () => request(() => [...records.values()]),
    getAllKeys: () => request(() => [...records.keys()]),
    put: (value: unknown, key?: string) => request(() => void records.set(keyOf(value, key), value)),
    delete: (key: string) => request(() => void records.delete(key)),
    add: (value: unknown, key?: string) =>
      request(() => {
        if (records.has(keyOf(value, key))) {
          throw Object.assign(new Error('Key already exists'), { name: 'ConstraintError' });
        }
        records.set(keyOf(value, key), value);
      }),
  };
}

export class MemoryIndexedDB {
  private readonly databases = new Map<string, Map<string, StoreData>>();

  open(name: string): MemoryRequest<unknown> {
    const isNew = !this.databases.has(name);
    const stores = this.databases.get(name) ?? new Map<string, StoreData>();
    this.databases.set(name, stores);
    const database = {
      objectStoreNames: { contains: (store: string) => stores.has(store) },
      createObjectStore: (store: string, options?: { keyPath?: string }) =>
        stores.set(store, { keyPath: options?.keyPath, records: new Map() }),
      close: () => undefined,
      transaction: () => {
        const transaction = { oncomplete: null as Listener, onerror: null as Listener, onabort: null as Listener };
        const complete = () => setTimeout(() => transaction.oncomplete?.(), 0);
        return Object.assign(transaction, {
          objectStore: (store: string) => objectStore(stores.get(store) as StoreData, complete),
        });
      },
    };
    const request: MemoryRequest<unknown> = new MemoryRequest();
    request.result = database;
    setTimeout(() => {
      if (isNew) request.onupgradeneeded?.();
      request.onsuccess?.();
    }, 0);
    return request;
  }
}
