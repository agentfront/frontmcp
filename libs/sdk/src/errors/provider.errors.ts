import { PROVIDER_SCOPE_REFUSAL } from '@frontmcp/di';

import { InternalMcpError } from './mcp.error';

/**
 * Thrown when a provider token is not registered.
 */
export class ProviderNotRegisteredError extends InternalMcpError {
  constructor(tokenName: string, context?: string) {
    super(
      context ? `Provider "${tokenName}" is not registered (${context})` : `Provider "${tokenName}" is not registered`,
      'PROVIDER_NOT_REGISTERED',
    );
  }
}

/**
 * Thrown when a provider's scope doesn't match the expected scope.
 */
export class ProviderScopeMismatchError extends InternalMcpError {
  constructor(tokenName: string, scopeName: string, registryName: string) {
    super(
      `Provider "${tokenName}" has scope "${scopeName}" but was resolved in registry "${registryName}"`,
      'PROVIDER_SCOPE_MISMATCH',
    );
  }
}

/**
 * Thrown when a provider is expected to be instantiated but isn't.
 */
export class ProviderNotInstantiatedError extends InternalMcpError {
  constructor(tokenName: string, scope?: string, context?: string) {
    const parts = [`Provider "${tokenName}" is not instantiated`];
    if (scope) parts.push(`in scope "${scope}"`);
    if (context) parts.push(`(${context})`);
    super(parts.join(' '), 'PROVIDER_NOT_INSTANTIATED');
  }
}

/**
 * Thrown when a circular dependency is detected.
 */
export class DependencyCycleError extends InternalMcpError {
  constructor(cycle: string) {
    super(`Circular dependency detected: ${cycle}`, 'DEPENDENCY_CYCLE');
  }
}

/**
 * Thrown when provider construction fails.
 */
export class ProviderConstructionError extends InternalMcpError {
  readonly originalError?: Error;

  constructor(tokenName: string, cause?: Error | string, qualifier?: string) {
    const causeMsg = cause instanceof Error ? cause.message : cause;
    const parts = [`Failed to construct provider "${tokenName}"`];
    if (qualifier) parts.push(`[${qualifier}]`);
    if (causeMsg) parts.push(`: ${causeMsg}`);
    super(parts.join(''), 'PROVIDER_CONSTRUCTION_FAILED');
    this.originalError = cause instanceof Error ? cause : undefined;
  }
}

/** A server was given a container (`@FrontMcp({ container })`) whose `dispose()` was called. */
export class ContainerDisposedError extends InternalMcpError {
  constructor() {
    super(
      "The container was disposed, so a server can't start on it: create the container again, or start the server without it",
      'CONTAINER_DISPOSED',
    );
  }
}

/**
 * A server on a container (`@FrontMcp({ container })`) declares a provider per request (CONTEXT-scoped) whose token
 * the container built as one instance; using that instance would give every caller the same object.
 */
export class ContainerProviderScopeError extends InternalMcpError {
  constructor(tokenName: string, scope: string) {
    super(
      `Provider "${tokenName}" has scope "${scope}" here, but the container built it as one instance for every caller: ` +
        'give it the same scope in the container, or list it in only one of them',
      'CONTAINER_PROVIDER_SCOPE',
    );
  }
}

/**
 * Thrown when a provider's `onBootstrap()` fails; the server, or `createContainer()`, does not start.
 */
export class ProviderBootstrapError extends InternalMcpError {
  readonly originalError?: Error;

  constructor(tokenName: string, cause: unknown) {
    const causeMsg = cause instanceof Error ? cause.message : String(cause);
    super(`Provider "${tokenName}" failed in onBootstrap(): ${causeMsg}`, 'PROVIDER_BOOTSTRAP_FAILED');
    this.originalError = cause instanceof Error ? cause : undefined;
  }
}

/**
 * Thrown when a provider dependency cannot be resolved.
 */
export class ProviderDependencyError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'PROVIDER_DEPENDENCY_ERROR');
  }
}

/**
 * Thrown when a scoped provider is accessed from the wrong scope.
 */
export class ProviderScopedAccessError extends InternalMcpError {
  constructor(tokenName: string, scopeName: string) {
    super(`Cannot access scoped provider "${tokenName}" from scope "${scopeName}"`, 'PROVIDER_SCOPED_ACCESS');
  }
}

/**
 * Thrown when a provider is not available in the current context.
 */
export class ProviderNotAvailableError extends InternalMcpError {
  constructor(tokenName: string, context?: string) {
    super(
      context ? `Provider "${tokenName}" is not available: ${context}` : `Provider "${tokenName}" is not available`,
      'PROVIDER_NOT_AVAILABLE',
    );
  }
}

/**
 * Thrown when a plugin dependency cannot be resolved.
 */
export class PluginDependencyError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'PLUGIN_DEPENDENCY_ERROR');
  }
}

/**
 * Thrown when a dependency has an invalid scope configuration.
 */
export class InvalidDependencyScopeError extends InternalMcpError {
  constructor(message: string) {
    super(message, 'INVALID_DEPENDENCY_SCOPE');
  }
}

/** The catalog entry of the 2.0 server-provider default, which the errors below name. */
const SHARED_SERVER_PROVIDERS_ENTRY =
  'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-041-server-providers-are-one-instance-per-server';

/**
 * A server provider (`@FrontMcp({ providers })`) is one instance for every endpoint, built before any of them, so it
 * can't inject what each endpoint builds for itself (`Scope`, `ScopeEntry`, `FrontMcpContextStorage`, ...), nor a
 * server provider built per endpoint (`perEndpoint: true`).
 */
export class ServerProviderScopeTokenError extends InternalMcpError {
  constructor(providerName: string, injectedName: string) {
    super(
      `Server provider "${providerName}" injects "${injectedName}", which each endpoint builds for itself, ` +
        'but a server provider is one instance for every endpoint. ' +
        `Set perEndpoint: true on "${providerName}" to build it once per endpoint, ` +
        `or move it to @App({ providers }). See ${SHARED_SERVER_PROVIDERS_ENTRY}`,
      'SERVER_PROVIDER_SCOPE_TOKEN',
    );
  }
}

/** `perEndpoint: true` on a provider that isn't a server provider: an app's providers already belong to its endpoint. */
export class PerEndpointProviderError extends InternalMcpError {
  constructor(providerName: string, owner: string) {
    super(
      `Provider "${providerName}" of ${owner} sets perEndpoint, which only @FrontMcp({ providers }) takes: ` +
        "an app's providers already belong to its endpoint. Remove perEndpoint, or move the provider to the server",
      'PER_ENDPOINT_PROVIDER',
    );
  }
}

/** A provider scope other than `GLOBAL` or `CONTEXT`, such as the removed `'session'` and `'request'` (BC2-180). */
export class InvalidProviderScopeError extends InternalMcpError {
  constructor(providerName: string) {
    super(`Provider "${providerName}": ${PROVIDER_SCOPE_REFUSAL}`, 'INVALID_PROVIDER_SCOPE');
  }
}
