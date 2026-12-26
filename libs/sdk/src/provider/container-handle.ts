import type { Token } from '@frontmcp/di';

import type { ProviderRecord, ProviderType } from '../common';
import type { SharedLifecycle } from './provider.lifecycle';

/** The providers of one of a container's lists, with the GLOBAL instances it built. */
export interface BuiltProviders {
  getAllSingletons(): ReadonlyMap<Token, unknown>;
  /** The provider for `token` as declared, and its instance. */
  getProviderInfo(token: Token): { def: ProviderRecord; instance: unknown };
}

/**
 * What a server started on a container (`@FrontMcp({ container })`) reads from it: the instances it built, and their
 * lifecycles, which the server's registries share, so the container's providers are built, bootstrapped and shut down
 * once, whatever starts on it.
 */
export interface ContainerHandle {
  /** The server-level providers. */
  readonly server: BuiltProviders;
  /** The server-level providers as declared, so a server adds those built per request (CONTEXT-scoped) too. */
  readonly serverDeclared: readonly ProviderType[];
  /** Each app's own providers, by app class. */
  readonly apps: ReadonlyMap<unknown, BuiltProviders>;
  /** The lifecycle bookkeeping of the container's providers: the first holder bootstraps one, the last shuts it down. */
  readonly lifecycles: WeakMap<object, SharedLifecycle>;
  /** The lifecycle hooks the container bootstrapped, its `@Duty` and `@Worker` lifecycles included. */
  readonly owned: WeakSet<object>;
  /** Each instance's `onReady()` run, by the first server on the container that serves; the others wait for it. */
  readonly readied: WeakMap<object, Promise<unknown[]>>;
  /** Whether the container started its `@Duty` and `@Worker` providers itself (`runBackground`). */
  readonly backgroundStarted: boolean;
  /** Whether the container's `dispose()` was called. */
  readonly disposed: boolean;
}

/** The property of a container that holds its handle; not enumerable. */
export const CONTAINER_HANDLE = Symbol.for('frontmcp:container-handle');

/** The handle of a container `createContainer()` made, or undefined for any other value. */
export function containerHandleOf(value: unknown): ContainerHandle | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  return (value as { [CONTAINER_HANDLE]?: ContainerHandle })[CONTAINER_HANDLE];
}
