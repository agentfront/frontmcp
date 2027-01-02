import { type ClassToken, type ClassType, type FactoryType, type Token, type Type, type ValueType } from '@frontmcp/di';

import { type ProviderMetadata } from '../metadata';

export type ProviderClassType<Provide> = ClassType<Provide> & ProviderMetadata;
export type ProviderValueType<Provide> = ValueType<Provide> & ProviderMetadata;
/** A factory provider; without `inject`, the factory receives no dependencies. */
export type ProviderFactoryType<Provide, Tokens extends readonly (ClassToken | Token)[]> = Omit<
  FactoryType<Provide, Tokens>,
  'inject'
> &
  Partial<Pick<FactoryType<Provide, Tokens>, 'inject'>> &
  ProviderMetadata;

export type ProviderType<
  Provide = unknown,
  Tokens extends readonly (ClassToken | Token)[] = readonly (ClassToken | Token)[],
> = Type<Provide> | ProviderClassType<Provide> | ProviderValueType<Provide> | ProviderFactoryType<Provide, Tokens>;

/** A GLOBAL provider whose `onBootstrap()` runs once it is built, after its dependencies and before the server lists anything. */
export interface OnBootstrap {
  onBootstrap(): void | Promise<void>;
}

/** A GLOBAL provider whose `onReady()` runs once the server serves on its transport. */
export interface OnReady {
  onReady(): void | Promise<void>;
}

/** A GLOBAL provider whose `onShutdown()` runs at shutdown, after its dependents', within `lifecycle.shutdownHookTimeoutMs`. */
export interface OnShutdown {
  onShutdown(): void | Promise<void>;
}

/**
 * A GLOBAL provider whose `onSessionEnd()` runs when a session ends: its client ended it with a DELETE or closed its
 * legacy SSE stream or in-process connection, the server released it (idle, expired, or to make room for another), or it
 * ended through another instance. It runs once on each instance that hears of the end, so it must be safe to run more than
 * once, within `lifecycle.shutdownHookTimeoutMs`. It does not run for a session that may go on: when the server stops, or
 * when another node takes the session over. Nor does it run for one that never began, whose `initialize` was refused or
 * whose client left before sending a request, unless a DELETE ends it by its id: another instance may have served it, so the
 * hooks run for any id its caller may end. Use it to release what the provider keeps for the session.
 */
export interface OnSessionEnd {
  onSessionEnd(sessionId: string): void | Promise<void>;
}

/**
 * Helper to define factory providers without tuple widening.
 * Enforces that `useFactory` params follow the `inject()` tokens (order + arity).
 *
 * Usage:
 *   const p = AsyncMcpProvider({
 *     provide: RedisProviderRef,
 *     inject: () => [ExpenseConfigRef, RedisType] as const,
 *     useFactory: async (config, redis) => new RedisProvider(redis),
 *   });
 */
export function AsyncProvider<Provide, const Tokens extends readonly (ClassToken | Token)[]>(
  cfg: ProviderFactoryType<Provide, Tokens>,
): ProviderFactoryType<Provide, Tokens> {
  return cfg;
}
