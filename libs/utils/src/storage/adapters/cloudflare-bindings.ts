// The Worker's `env`, kept on globalThis so every copy of this package in a Worker bundle reads the same bindings.
import { StorageConnectionError } from '../errors';

const WORKER_BINDINGS = Symbol.for('frontmcp.worker-bindings');

type BindingsHolder = { [WORKER_BINDINGS]?: Readonly<Record<string, unknown>> };

/** Default binding of the KV namespace store (`type: 'cloudflare-kv'`). */
export const DEFAULT_KV_BINDING = 'FRONTMCP_KV';

/** Default binding of the D1 database store (`type: 'cloudflare-d1'`). */
export const DEFAULT_D1_BINDING = 'FRONTMCP_DB';

/** Default binding of the Durable Object store (`type: 'cloudflare-durable-object'`). */
export const DEFAULT_DURABLE_OBJECT_STORE_BINDING = 'FRONTMCP_STORE';

/**
 * Record the Worker's `env`, where stores find their bindings. `@frontmcp/edge` and the SDK's fetch handler call it
 * with each request's `env`; call it yourself before a store is used outside them.
 */
export function setWorkerBindings(env: unknown): void {
  if (env !== null && typeof env === 'object')
    (globalThis as BindingsHolder)[WORKER_BINDINGS] = env as Record<string, unknown>;
}

/** The binding `name` of the Worker's `env`, or undefined when no `env` was recorded or it has no such binding. */
export function workerBinding(name: string): unknown {
  return (globalThis as BindingsHolder)[WORKER_BINDINGS]?.[name];
}

/** The binding `name`, checked with `isBinding`; throws naming the wrangler.toml section that declares it. */
export function requireWorkerBinding<Binding>(
  name: string,
  backend: string,
  wranglerSection: string,
  isBinding: (value: unknown) => value is Binding,
): Binding {
  return checkedBinding(workerBinding(name), name, backend, wranglerSection, isBinding);
}

/** `value`, the binding `name`, checked with `isBinding`; throws naming the wrangler.toml section that declares it. */
export function checkedBinding<Binding>(
  value: unknown,
  name: string,
  backend: string,
  wranglerSection: string,
  isBinding: (value: unknown) => value is Binding,
): Binding {
  if (isBinding(value)) return value;
  const problem =
    value === undefined
      ? `the Worker has no binding "${name}"`
      : `the Worker's binding "${name}" is not a ${wranglerSection} binding`;
  throw new StorageConnectionError(
    `${backend}: ${problem}. Declare it in wrangler.toml (${wranglerSection}), or in frontmcp.config ` +
      'deployments[].storage so `frontmcp build --target cloudflare` writes it',
    undefined,
    backend,
  );
}
