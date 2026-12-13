/**
 * AuthProvidersRegistry - Registry for credential providers
 *
 * Manages registration and lookup of credential providers.
 * Providers are registered at scope initialization and
 * remain available for the lifetime of the scope.
 */

import { Token } from '@frontmcp/di';

import { AuthInvalidInputError, CredentialProviderAlreadyRegisteredError } from '../errors/auth-internal.errors';
import type { Credential } from '../session';
import type {
  AuthProvidersVaultOptions,
  CredentialProviderConfig,
  CredentialScope,
  LoadingStrategy,
} from './auth-providers.types';

/**
 * Normalized provider config with defaults applied
 */
export interface NormalizedProviderConfig<T extends Credential = Credential> extends Required<
  Pick<CredentialProviderConfig<T>, 'name' | 'scope' | 'loading'>
> {
  description?: string;
  cacheTtl: number;
  storedTtl?: number;
  factory: CredentialProviderConfig<T>['factory'];
  refresh?: CredentialProviderConfig<T>['refresh'];
  refreshableByCaller?: boolean;
  toHeaders?: CredentialProviderConfig<T>['toHeaders'];
  onRevoke?: CredentialProviderConfig<T>['onRevoke'];
  strictRevoke?: boolean;
  origins?: string[];
  metadata?: Record<string, unknown>;
  required: boolean;
  connect?: CredentialProviderConfig<T>['connect'];
  connections?: boolean;
}

/**
 * AuthProvidersRegistry - Manages credential provider configurations
 */
export class AuthProvidersRegistry {
  private readonly providers = new Map<string, NormalizedProviderConfig>();
  private readonly defaultCacheTtl: number;

  constructor(options?: AuthProvidersVaultOptions) {
    this.defaultCacheTtl = options?.defaultCacheTtl ?? 3600000; // 1 hour

    if (options?.providers) {
      for (const provider of options.providers) {
        this.register(provider);
      }
    }
  }

  /**
   * Register a credential provider
   *
   * @param config - Provider configuration
   * @throws CredentialProviderAlreadyRegisteredError if provider with same name already registered
   * @throws AuthInvalidInputError for a name with `:`, which separates a provider from its connection in keys, or
   *   `connections` on a `global` provider
   */
  register<T extends Credential = Credential>(config: CredentialProviderConfig<T>): void {
    if (this.providers.has(config.name)) {
      throw new CredentialProviderAlreadyRegisteredError(config.name);
    }
    if (config.name.includes(':')) {
      throw new AuthInvalidInputError(`Credential provider "${config.name}": a provider name cannot hold ":"`);
    }
    if (config.connections && config.scope === 'global') {
      throw new AuthInvalidInputError(
        `Credential provider "${config.name}": connections is for a provider whose scope is user or session`,
      );
    }
    if (config.connect !== undefined) assertConnect(config.name, config.scope, config.connect);
    for (const origin of config.origins ?? []) assertOrigin(config.name, origin);

    const normalized = this.normalize(config);
    // Cast to base type for storage - generic is preserved on retrieval via get<T>()
    this.providers.set(config.name, normalized as unknown as NormalizedProviderConfig);
  }

  /**
   * Unregister a credential provider
   *
   * @param name - Provider name to unregister
   * @returns true if provider was unregistered, false if not found
   */
  unregister(name: string): boolean {
    return this.providers.delete(name);
  }

  /**
   * Get a provider configuration by name
   *
   * @param name - Provider name
   * @returns Provider config or undefined if not found
   */
  get<T extends Credential = Credential>(name: string): NormalizedProviderConfig<T> | undefined {
    return this.providers.get(name) as NormalizedProviderConfig<T> | undefined;
  }

  /**
   * Check if a provider is registered
   *
   * @param name - Provider name
   * @returns true if provider is registered
   */
  has(name: string): boolean {
    return this.providers.has(name);
  }

  /**
   * Get all registered provider names
   */
  getNames(): string[] {
    return [...this.providers.keys()];
  }

  /**
   * Get all provider configurations
   */
  getAll(): NormalizedProviderConfig[] {
    return [...this.providers.values()];
  }

  /**
   * Get providers by scope
   *
   * @param scope - Credential scope to filter by
   */
  getByScope(scope: CredentialScope): NormalizedProviderConfig[] {
    return this.getAll().filter((p) => p.scope === scope);
  }

  /**
   * Get providers by loading strategy
   *
   * @param loading - Loading strategy to filter by
   */
  getByLoading(loading: LoadingStrategy): NormalizedProviderConfig[] {
    return this.getAll().filter((p) => p.loading === loading);
  }

  /**
   * Get providers that are required
   */
  getRequired(): NormalizedProviderConfig[] {
    return this.getAll().filter((p) => p.required);
  }

  /**
   * Get providers that should be eagerly loaded
   */
  getEager(): NormalizedProviderConfig[] {
    return this.getByLoading('eager');
  }

  /**
   * Get providers that should be lazily loaded
   */
  getLazy(): NormalizedProviderConfig[] {
    return this.getByLoading('lazy');
  }

  /**
   * Get the number of registered providers
   */
  get size(): number {
    return this.providers.size;
  }

  /**
   * Check if registry is empty
   */
  isEmpty(): boolean {
    return this.providers.size === 0;
  }

  /**
   * Clear all registered providers
   */
  clear(): void {
    this.providers.clear();
  }

  /**
   * Normalize provider config with defaults
   */
  private normalize<T extends Credential>(config: CredentialProviderConfig<T>): NormalizedProviderConfig<T> {
    return {
      name: config.name,
      description: config.description,
      scope: config.scope,
      loading: config.loading,
      cacheTtl: config.cacheTtl ?? this.defaultCacheTtl,
      storedTtl: config.storedTtl,
      factory: config.factory,
      refresh: config.refresh,
      refreshableByCaller: config.refreshableByCaller,
      toHeaders: config.toHeaders,
      onRevoke: config.onRevoke,
      strictRevoke: config.strictRevoke,
      origins: config.origins,
      metadata: config.metadata,
      required: config.required ?? false,
      connect: config.connect,
      connections: config.connections === true,
    };
  }
}

/** Refuse a `connect` that is not a page for a `user` provider with a `verify` function. */
function assertConnect(name: string, scope: CredentialScope, connect: unknown): void {
  const page = connect as { label?: unknown; verify?: unknown } | null;
  const problem =
    scope !== 'user'
      ? 'connect is for a provider whose scope is user'
      : typeof page?.verify !== 'function'
        ? 'connect.verify must be a function'
        : page.label !== undefined && (typeof page.label !== 'string' || page.label === '')
          ? 'connect.label must be a non-empty string'
          : undefined;
  if (problem) throw new AuthInvalidInputError(`Credential provider "${name}": ${problem}`);
}

/** Refuse an `origins` entry that is neither an origin nor `<scheme>://*.<host>`. */
function assertOrigin(name: string, origin: string): void {
  const host = /^([a-z][a-z0-9+.-]*:\/\/)\*\.(.+)$/i.exec(origin);
  let parsed: URL | undefined;
  try {
    parsed = new URL(host ? `${host[1]}${host[2]}` : origin);
  } catch {
    parsed = undefined;
  }
  const expected = parsed && (host ? `${parsed.protocol}//*.${parsed.host}` : parsed.origin);
  if (!parsed || expected !== origin) {
    throw new AuthInvalidInputError(
      `Credential provider "${name}": origins entry "${origin}" is not an origin such as https://api.example.com or https://*.example.com`,
    );
  }
}

/**
 * DI Token for AuthProvidersRegistry
 */
export const AUTH_PROVIDERS_REGISTRY = Symbol.for('frontmcp:AUTH_PROVIDERS_REGISTRY') as Token<AuthProvidersRegistry>;
