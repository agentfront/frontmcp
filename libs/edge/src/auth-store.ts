/**
 * The Durable Object class of the stores kept in one Durable Object instance: the auth store of `local` and `remote`
 * auth (#1620) and the `cloudflare-durable-object` store of sessions' state, rate limits, tasks and credentials (#1632).
 * One instance serves every request, so its storage is strongly consistent and a compare-and-set is atomic.
 */
import {
  CloudflareDurableObjectStorageAdapter,
  DurableObjectStorageAdapter,
  DurableObjectStoreCallError,
  serveDurableObjectStorageCall,
  type DurableObjectKeyValueStorage,
} from '@frontmcp/utils';

export { DurableObjectStorageAdapter, type DurableObjectKeyValueStorage };

/** The instance the auth store addresses. */
export const AUTH_STORE_INSTANCE = 'frontmcp-auth-store';

/**
 * The Durable Object class of a store. Export it from the Worker entry and bind it in `wrangler.toml`;
 * `frontmcp build --target cloudflare` does both for `deployments[].authStore` and `deployments[].storage.durableObject`.
 */
export class StorageDurableObject {
  readonly #adapter: DurableObjectStorageAdapter;

  constructor(state: unknown, _env?: unknown) {
    const storage = (state as { storage?: DurableObjectKeyValueStorage } | undefined)?.storage;
    if (!storage) throw new Error('StorageDurableObject: the Durable Object state has no storage.');
    this.#adapter = new DurableObjectStorageAdapter(storage);
  }

  /** The Durable Object alarm: drops the expired rows. */
  alarm(): Promise<void> {
    return this.#adapter.exclusive(() => this.#adapter.sweepExpired());
  }

  fetch(request: Request): Promise<Response> {
    return serveDurableObjectStorageCall(this.#adapter, request);
  }
}

/** The auth store's Durable Object class: the same class as {@link StorageDurableObject}. */
export const AuthStoreDurableObject = StorageDurableObject;
export type AuthStoreDurableObject = StorageDurableObject;

/** Raised on the Worker side for a call the auth store Durable Object refused. */
export class AuthStoreCallError extends DurableObjectStoreCallError {
  constructor(operation: string, name: string, message: string) {
    super(operation, name, message, 'Auth store');
    this.name = 'AuthStoreCallError';
  }
}

/**
 * The Worker side of the auth store: a `StorageAdapter` whose calls run in the auth store instance of the Durable
 * Object bound as `binding` in the `env` that `resolveEnv()` returns.
 */
export class DurableObjectStorageClient extends CloudflareDurableObjectStorageAdapter {
  constructor(
    binding: string,
    private readonly resolveEnv: () => unknown,
  ) {
    super({ binding, name: AUTH_STORE_INSTANCE });
  }

  protected override callError(operation: string, name: string, message: string): Error {
    return new AuthStoreCallError(operation, name, message);
  }

  protected override bindingValue(): unknown {
    return (this.resolveEnv() as Record<string, unknown> | undefined)?.[this.binding];
  }
}
