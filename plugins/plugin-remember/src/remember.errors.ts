import { InternalMcpError, PublicMcpError } from '@frontmcp/sdk';

/**
 * Raised when Remember has no per-client identity to namespace storage with
 * (GHSA-225p-f8jh-f3rh).
 *
 * Failing the call is the point: the alternative is a namespace shared by every client,
 * which silently turns one caller's memory into another's. It is a public error, so the caller
 * reads why in every environment rather than an internal-error notice.
 */
export class RememberIdentityError extends PublicMcpError {
  override readonly name = 'RememberIdentityError';

  constructor(message: string) {
    super(message, 'REMEMBER_IDENTITY_REQUIRED', 403);
  }
}

/**
 * Raised when a memory tool is called with a scope outside `tools.allowedScopes`, including the
 * default scope when the caller omitted one. The model needs the message to retry with a valid
 * scope, so it is public rather than an internal-error notice.
 */
export class RememberScopeNotAllowedError extends PublicMcpError {
  override readonly name = 'RememberScopeNotAllowedError';

  constructor(scope: string, allowedScopes: readonly string[]) {
    super(
      `Scope '${scope}' is not allowed. Allowed scopes: ${allowedScopes.join(', ')}`,
      'REMEMBER_SCOPE_NOT_ALLOWED',
      400,
    );
  }
}

/** Raised at startup for a plugin option that cannot work, such as a fractional or negative `defaultTTL`. */
export class RememberConfigurationError extends InternalMcpError {
  override readonly name = 'RememberConfigurationError';

  constructor(message: string) {
    super(message, 'REMEMBER_CONFIGURATION');
  }
}

/** A `set()` that would take its owner past `quota.maxEntries` or `quota.maxBytes`. */
export class RememberQuotaExceededError extends PublicMcpError {
  override readonly name = 'RememberQuotaExceededError';

  constructor(
    readonly limit: 'maxEntries' | 'maxBytes',
    readonly max: number,
  ) {
    super(
      limit === 'maxEntries'
        ? `Memory is full: at most ${max} values may be kept`
        : `Memory is full: at most ${max} bytes may be kept`,
      'REMEMBER_QUOTA_EXCEEDED',
      413,
      undefined,
      { say: 'Forget memories that are no longer needed, then store this one again' },
    );
  }

  override publicData(): { limit: string; max: number } {
    return { limit: this.limit, max: this.max };
  }
}

/**
 * Raised when a value is read or replaced that a version before 2.0.0 stored, in a scope that outlives a session. Such a
 * value opens only with `encryption.earlierValues: 'rewrite'`. To give it up instead, forget its key.
 */
export class RememberEarlierEntryError extends PublicMcpError {
  override readonly name = 'RememberEarlierEntryError';

  constructor(refusal: string) {
    super(refusal, 'REMEMBER_EARLIER_ENTRY', 409);
  }
}
