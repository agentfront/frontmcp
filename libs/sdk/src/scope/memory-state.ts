// file: libs/sdk/src/scope/memory-state.ts

import { getRuntimeContext, isProduction } from '@frontmcp/utils';

import { InMemoryStateError } from '../errors';

/** A store a server keeps in memory, and the option that moves it to a shared one. */
export interface InMemoryStore {
  store: string;
  option: string;
}

/** What a built scope keeps in memory, as the scope reads it from the stores it opened. */
export interface MemoryStateFacts {
  sessions: boolean;
  signIns: boolean;
  rateLimits: boolean;
  tasks: boolean;
  elicitation: boolean;
  eventStore: boolean;
  eventSubscriptions: boolean;
  jobs: boolean;
  credentials: boolean;
  plugins: readonly InMemoryStore[];
}

const SDK_STORES: ReadonlyArray<[keyof Omit<MemoryStateFacts, 'plugins'>, InMemoryStore]> = [
  ['sessions', { store: 'sessions', option: 'redis, or transport.persistence' }],
  ['signIns', { store: 'sign-ins, authorization codes and refresh tokens', option: 'auth.tokenStorage' }],
  ['rateLimits', { store: 'rate-limit counts', option: 'throttle.storage' }],
  ['tasks', { store: 'background tasks', option: 'tasks.redis or tasks.sqlite, or tasks.enabled: false' }],
  ['elicitation', { store: 'pending elicitation requests', option: 'elicitation.redis' }],
  ['eventStore', { store: 'SSE resumability events', option: 'transport.eventStore.redis' }],
  ['eventSubscriptions', { store: 'webhook subscriptions to events, and their deliveries', option: 'events.store' }],
  ['jobs', { store: 'job and workflow runs', option: 'jobs.store' }],
  ['credentials', { store: 'authProviders credentials', option: 'authProvidersVault.storage' }],
];

/** Whether a transport protocol keeps MCP sessions; a stateless-only server has none to store. */
export function servesSessions(protocol: {
  sse: boolean;
  streamable: boolean;
  json: boolean;
  legacy: boolean;
}): boolean {
  return protocol.sse || protocol.streamable || protocol.json || protocol.legacy;
}

/** The stores the facts name, the SDK's first, then the plugins'. */
export function inMemoryStoresOf(facts: MemoryStateFacts): InMemoryStore[] {
  return [...SDK_STORES.filter(([fact]) => facts[fact]).map(([, store]) => store), ...facts.plugins];
}

/** How a server runs: a long-lived process, or a serverless handler the platform may start anew on any request. */
export type ServerLifetime = 'process' | 'serverless';

const LOST_WHEN: Record<ServerLifetime, string> = {
  process: 'lost on restart',
  serverless: 'lost whenever the platform starts a new instance, which can happen on any request,',
};

/** The startup warning, or with `storage: { memory: 'error' }` the refusal, that lists the stores kept in memory. */
export function describeInMemoryState(
  stores: readonly InMemoryStore[],
  lifetime: ServerLifetime,
  refused = false,
): string {
  return [
    `This production server keeps this state in memory, so it is ${LOST_WHEN[lifetime]} and not shared between instances:`,
    ...stores.map(({ store, option }) => `  - ${store} (set ${option})`),
    refused
      ? "Set each store explicitly, or set storage.memory to 'warn' or 'acknowledged' to start on memory."
      : "Set each store explicitly, or set storage: { memory: 'acknowledged' } to keep memory and silence this warning.",
  ].join('\n');
}

/**
 * Report, once at startup, the state a production server that serves HTTP keeps in memory, as `storage.memory` asks:
 * a warning by default, nothing when acknowledged, a refusal with `'error'`. A server in a browser page is not checked.
 *
 * @throws InMemoryStateError with `storage: { memory: 'error' }` when a store is kept in memory.
 */
export async function reportInMemoryState(
  scopes: ReadonlyArray<{ inMemoryState(): Promise<InMemoryStore[]> }>,
  config: { storage?: { memory?: 'warn' | 'acknowledged' | 'error' } },
  logger: { warn(message: string): void } | undefined,
  lifetime: ServerLifetime,
  runtime = getRuntimeContext().runtime,
): Promise<void> {
  const mode = config.storage?.memory ?? 'warn';
  if (!isProduction() || mode === 'acknowledged' || runtime === 'browser') return;
  const byStore = new Map<string, InMemoryStore>();
  for (const scope of scopes) for (const entry of await scope.inMemoryState()) byStore.set(entry.store, entry);
  if (byStore.size === 0) return;
  const stores = [...byStore.values()];
  if (mode === 'error') throw new InMemoryStateError(describeInMemoryState(stores, lifetime, true));
  (logger ?? console).warn(describeInMemoryState(stores, lifetime));
}
