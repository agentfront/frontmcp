import { AuthInternalError } from './auth-internal.error';

/**
 * Thrown when encryption context is not set.
 */
export class EncryptionContextNotSetError extends AuthInternalError {
  constructor() {
    super('Encryption context is not set', 'ENCRYPTION_CONTEXT_NOT_SET');
  }
}

/**
 * Thrown when loading a vault fails.
 */
export class VaultLoadError extends AuthInternalError {
  readonly originalError?: Error;

  constructor(vaultId: string, originalError?: Error) {
    super(`Failed to load vault "${vaultId}"${originalError ? `: ${originalError.message}` : ''}`, 'VAULT_LOAD_ERROR');
    this.originalError = originalError;
  }
}

/**
 * Thrown when a vault entity is not found.
 */
export class VaultNotFoundError extends AuthInternalError {
  constructor(entityType: string, id: string) {
    super(`${entityType} "${id}" not found in vault`, 'VAULT_NOT_FOUND');
  }
}

/**
 * Thrown when a token is not available (e.g., expired, not yet obtained).
 */
export class TokenNotAvailableError extends AuthInternalError {
  /** Whether the provider gave no answer, so the token may be available later; it was refused otherwise. */
  readonly isTemporary: boolean;

  constructor(message: string, { isTemporary = false }: { isTemporary?: boolean } = {}) {
    super(message, 'TOKEN_NOT_AVAILABLE');
    this.isTemporary = isTemporary;
  }
}

/**
 * Thrown when a token store is required but not configured.
 */
export class TokenStoreRequiredError extends AuthInternalError {
  constructor(context: string) {
    super(`Token store is required for ${context}`, 'TOKEN_STORE_REQUIRED');
  }
}

/**
 * Thrown when no provider ID is available.
 */
export class NoProviderIdError extends AuthInternalError {
  constructor(message: string) {
    super(message, 'NO_PROVIDER_ID');
  }
}

/**
 * Thrown when a potential token leak is detected.
 */
export class TokenLeakDetectedError extends AuthInternalError {
  constructor(detail: string) {
    super(`Token leak detected: ${detail}`, 'TOKEN_LEAK_DETECTED');
  }
}

/**
 * Thrown when a session secret is required but not configured.
 */
export class SessionSecretRequiredError extends AuthInternalError {
  constructor(component: string) {
    super(`Session secret is required for ${component}`, 'SESSION_SECRET_REQUIRED');
  }
}

/**
 * Thrown when tokens will be minted in production but no signing secret is set.
 */
export class JwtSecretRequiredError extends AuthInternalError {
  constructor(mode: string) {
    super(
      `JWT_SECRET is required in production for auth.mode "${mode}". Without it the server signs tokens ` +
        'with a random per-process secret, so every restart invalidates outstanding tokens and any second ' +
        'instance or isolate rejects tokens the first one minted.',
      'JWT_SECRET_REQUIRED',
    );
  }
}

/**
 * Thrown at startup when `authProvidersVault` keeps credentials in a shared store in production, and neither
 * `VAULT_SECRET` nor `authProvidersVault.keys` gives the secret they are encrypted with.
 */
export class VaultSecretRequiredError extends AuthInternalError {
  constructor(store: string) {
    super(
      `VAULT_SECRET is required in production: authProvidersVault keeps credentials in ${store}, encrypted with a key ` +
        'derived from VAULT_SECRET (or authProvidersVault.keys), and no longer from JWT_SECRET. Set VAULT_SECRET ' +
        '(openssl rand -hex 32) to the same value on every instance. To keep reading credentials 1.x encrypted under ' +
        'JWT_SECRET, set VAULT_SECRET to the value of JWT_SECRET, or list that value in VAULT_SECRET_PREVIOUS.',
      'VAULT_SECRET_REQUIRED',
    );
  }
}

/**
 * Thrown when a JWT signing secret is present but too weak to use.
 */
export class JwtSecretWeakError extends AuthInternalError {
  constructor(byteLength: number) {
    super(
      `JWT_SECRET is ${byteLength} bytes; HS256 requires at least 32 (RFC 7518 §3.2). ` +
        'A shorter secret is guessable, and whoever guesses it can forge tokens for this server. ' +
        'Generate one with `openssl rand -hex 32`.',
      'JWT_SECRET_INVALID',
    );
  }
}

/**
 * Thrown at startup when the configured `signKey` or `jwks` can't sign or be published.
 */
export class SigningKeyInvalidError extends AuthInternalError {
  constructor(message: string) {
    super(message, 'SIGNING_KEY_INVALID');
  }
}

/**
 * Thrown when a credential provider is already registered.
 */
export class CredentialProviderAlreadyRegisteredError extends AuthInternalError {
  constructor(name: string) {
    super(`Credential provider "${name}" is already registered`, 'CREDENTIAL_PROVIDER_ALREADY_REGISTERED');
  }
}

/**
 * Thrown when a tool reads an auth provider's credential on a server that registers no auth providers.
 * Public: the client sees the message, which names the provider and the setting to add.
 */
export class AuthProvidersNotConfiguredError extends AuthInternalError {
  override readonly isPublic = true;

  constructor(providerName?: string) {
    const register = 'Register it in @FrontMcp({ authProvidersVault: { providers: [...] } }).';
    super(
      providerName === undefined
        ? 'Auth providers are not configured: this server registers no auth providers. Register them in @FrontMcp({ authProvidersVault: { providers: [...] } }).'
        : `Auth provider "${providerName}" is not configured: this server registers no auth providers. ${register}`,
      'AUTH_PROVIDERS_NOT_CONFIGURED',
    );
  }
}

/**
 * Thrown when orchestrated auth is not available.
 */
export class OrchestratedAuthNotAvailableError extends AuthInternalError {
  constructor() {
    super('Orchestrated auth is not available', 'ORCHESTRATED_AUTH_NOT_AVAILABLE');
  }
}

/**
 * Thrown when encryption key is not configured.
 */
export class EncryptionKeyNotConfiguredError extends AuthInternalError {
  constructor() {
    super('Encryption key is not configured', 'ENCRYPTION_KEY_NOT_CONFIGURED');
  }
}

/**
 * Thrown when session ID is empty.
 */
export class SessionIdEmptyError extends AuthInternalError {
  constructor(storeName: string) {
    super(`Session ID must not be empty (${storeName})`, 'SESSION_ID_EMPTY');
  }
}

/**
 * Thrown when elicitation secret is required but not configured.
 */
export class ElicitationSecretRequiredError extends AuthInternalError {
  constructor() {
    super('Elicitation secret is required', 'ELICITATION_SECRET_REQUIRED');
  }
}

/**
 * Thrown when scope access is denied for a provider.
 */
export class ScopeDeniedError extends AuthInternalError {
  constructor(providerId: string) {
    super(`Scope access denied for provider "${providerId}"`, 'SCOPE_DENIED');
  }
}

/**
 * Thrown when an in-memory store is required but not available.
 */
export class InMemoryStoreRequiredError extends AuthInternalError {
  constructor(component: string) {
    super(`In-memory store is required for ${component}`, 'INMEMORY_STORE_REQUIRED');
  }
}

/**
 * Thrown when orchestrator JWKS is not available.
 */
export class OrchestratorJwksNotAvailableError extends AuthInternalError {
  constructor() {
    super('Orchestrator JWKS is not available', 'ORCHESTRATOR_JWKS_NOT_AVAILABLE');
  }
}

/**
 * Thrown when `auth.secureStore` names a backing that cannot be used, instead of keeping the secrets in memory.
 */
export class SecureStoreConfigError extends AuthInternalError {
  constructor(message: string) {
    super(`Invalid auth.secureStore: ${message}`, 'SECURE_STORE_CONFIG_INVALID');
  }
}

/**
 * Thrown when invalid input is provided to an auth operation.
 */
export class AuthInvalidInputError extends AuthInternalError {
  constructor(message: string) {
    super(message, 'AUTH_INVALID_INPUT');
  }
}

/**
 * Thrown when a credential storage operation fails.
 */
export class CredentialStorageError extends AuthInternalError {
  constructor(message: string) {
    super(message, 'CREDENTIAL_STORAGE_ERROR');
  }
}

/**
 * Thrown when a federated auth flow encounters an error.
 */
export class AuthFlowError extends AuthInternalError {
  constructor(message: string, code = 'AUTH_FLOW_ERROR') {
    super(message, code);
  }
}

/**
 * Thrown when `this.authProviders.set()`, `rotate()`, `revoke()` or `revokeAll()` cannot change the caller's credential.
 * The message names the provider and the reason, never a credential.
 */
export class CredentialChangeRefusedError extends AuthInternalError {
  constructor(providerName: string, operation: string, reason: string) {
    super(
      `Cannot ${operation} the credential of auth provider "${providerName}": ${reason}`,
      'CREDENTIAL_CHANGE_REFUSED',
    );
  }
}

/**
 * Where a credential failed: the provider's `factory`, its `refresh`, `authProvidersVault.source`, or its `onRevoke`
 * (`revoke`).
 */
export type CredentialFailureStage = 'factory' | 'refresh' | 'source' | 'revoke';

/** What is logged of an error a credential factory, refresh, source or `onRevoke` threw: never its message. */
export interface CredentialFailureSummary {
  name: string;
  code?: string | number;
  status?: number;
}

const FAILURE_MESSAGES: Record<CredentialFailureStage, (provider: string) => string> = {
  factory: (provider) => `The credential of auth provider "${provider}" could not be loaded`,
  refresh: (provider) => `The credential of auth provider "${provider}" could not be refreshed`,
  source: (provider) => `authProvidersVault.source failed on the credential of auth provider "${provider}"`,
  revoke: (provider) => `The credential of auth provider "${provider}" could not be revoked upstream`,
};

/**
 * Thrown in place of an error a credential factory, refresh or source threw, or the `onRevoke` of a provider with
 * `strictRevoke`. Its message is fixed and names only the provider, so the client sees it with the error ID; the server
 * logs the original as `failure`, its message at debug.
 */
export class CredentialProviderFailedError extends AuthInternalError {
  override readonly isPublic = true;
  override readonly statusCode = 502;

  constructor(
    readonly provider: string,
    readonly stage: CredentialFailureStage,
    readonly failure: CredentialFailureSummary,
  ) {
    super(FAILURE_MESSAGES[stage](provider), 'CREDENTIAL_PROVIDER_FAILED');
  }

  override getPublicMessage(): string {
    return `${this.message} (error ID: ${this.errorId})`;
  }
}

/** What failed on the credential store: reading the caller's credential, or storing it. */
export type CredentialStoreOperation = 'read' | 'write';

/**
 * Thrown with `authProvidersVault.onStoreError: 'fail'` when the store that keeps credentials can't be read or
 * written, in place of acquiring the credential again or handing out one it could not keep. Public (503) and
 * retryable: its message names the provider and the store (`memory`, `redis`, `sqlite`, `upstash`, `vercelKv`,
 * `adapter` or `auth.tokenStorage`), never the store's error, which the server logs as `failure`.
 */
export class CredentialStoreUnavailableError extends AuthInternalError {
  override readonly isPublic = true;
  override readonly statusCode = 503;

  constructor(
    readonly provider: string,
    readonly store: string,
    readonly operation: CredentialStoreOperation,
    readonly failure: CredentialFailureSummary,
  ) {
    super(
      `The credential store (${store}) could not be ${operation === 'read' ? 'read' : 'written'} for auth provider ` +
        `"${provider}". Retry shortly`,
      'CREDENTIAL_STORE_UNAVAILABLE',
    );
  }

  override getPublicMessage(): string {
    return `${this.message} (error ID: ${this.errorId})`;
  }

  publicData(): { provider: string; store: string; operation: CredentialStoreOperation; retryable: true } {
    return { provider: this.provider, store: this.store, operation: this.operation, retryable: true };
  }
}

/**
 * Thrown when claims of a token issued for an assertion grant (`auth.assertionGrants`) would start or continue another
 * grant: that token ends with its entry, so nothing that outlives it is made from it.
 */
export class GrantFromAssertionError extends AuthInternalError {
  constructor() {
    super('A token issued for an assertion grant starts no other grant', 'GRANT_FROM_ASSERTION');
  }
}
