import * as utils from '@frontmcp/utils';

import * as edge from '../index';
import * as authStore from '../auth-store';
import * as decoratedWorker from '../decorated-worker';

/**
 * The Worker that `frontmcp build --target cloudflare` writes with deployments[].sessions imports
 * `createDecoratedWorker` from the package root, so the root has to expose it as the module defines it.
 */
describe('@frontmcp/edge public API', () => {
  it('exports the decorated Worker the cloudflare build target imports', () => {
    expect(edge.createDecoratedWorker).toBe(decoratedWorker.createDecoratedWorker);
    expect(edge.DEFAULT_DECORATED_SESSION_BINDING).toBe('FRONTMCP_SESSIONS');
  });

  it('exports the auth store the cloudflare build target binds for deployments[].authStore', () => {
    expect(edge.DEFAULT_AUTH_STORE_BINDING).toBe('FRONTMCP_AUTH_STORE');
    expect(edge.withAuthTokenStorage).toBe(decoratedWorker.withAuthTokenStorage);
    expect(edge.AuthStoreDurableObject).toBe(authStore.AuthStoreDurableObject);
    expect(edge.DurableObjectStorageAdapter).toBe(authStore.DurableObjectStorageAdapter);
    expect(edge.DurableObjectStorageClient).toBe(authStore.DurableObjectStorageClient);
    expect(edge.AuthStoreCallError).toBe(authStore.AuthStoreCallError);
  });

  it('exports the Durable Object class and the adapters of the Cloudflare stores (#1632)', () => {
    expect(edge.StorageDurableObject).toBe(authStore.StorageDurableObject);
    expect(edge.AuthStoreDurableObject).toBe(edge.StorageDurableObject);
    expect(edge.CloudflareKvStorageAdapter).toBe(utils.CloudflareKvStorageAdapter);
    expect(edge.CloudflareD1StorageAdapter).toBe(utils.CloudflareD1StorageAdapter);
    expect(edge.CloudflareDurableObjectStorageAdapter).toBe(utils.CloudflareDurableObjectStorageAdapter);
    expect(edge.setWorkerBindings).toBe(utils.setWorkerBindings);
  });
});
