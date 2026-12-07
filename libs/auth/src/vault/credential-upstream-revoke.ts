import type { AuthLogger } from '../common/auth-logger.interface';
import type { AuthProvidersRegistry } from './auth-providers.registry';
import type { CredentialRevokeRequest, CredentialUpstreamRevoker, CredentialUseListener } from './auth-providers.types';
import { credentialFailureOf } from './credential-failure';

/** How long a provider's `onRevoke` may run before it counts as failed, in ms. */
export const UPSTREAM_REVOKE_TIMEOUT_MS = 10_000;

/**
 * Runs the registered providers' `onRevoke`. A failure is logged without its message, with an error ID, and reported
 * as a `revoke-error` use; it is thrown only for a provider with `strictRevoke`.
 */
export function createUpstreamRevoker(
  registry: AuthProvidersRegistry,
  logger?: AuthLogger,
  onUse?: CredentialUseListener,
): CredentialUpstreamRevoker {
  return {
    revokes: (provider) => typeof registry.get(provider)?.onRevoke === 'function',
    strict: (provider) => registry.get(provider)?.strictRevoke === true,
    revoke: async ({ provider, connection, scope, credential, caller, reason }: CredentialRevokeRequest) => {
      const config = registry.get(provider);
      const onRevoke = config?.onRevoke;
      if (!onRevoke) return;
      try {
        await withinTimeout((signal) =>
          onRevoke(credential, {
            provider,
            ...(connection !== undefined && { connection }),
            scope,
            reason,
            caller,
            metadata: config.metadata,
            signal,
          }),
        );
      } catch (error) {
        const failure = credentialFailureOf(error, provider, 'revoke', logger, [credential]);
        onUse?.({
          type: 'revoke-error',
          providers: [provider],
          ...(connection !== undefined && { connection }),
          caller,
          at: Date.now(),
          reason,
          errorId: failure.errorId,
        });
        if (config.strictRevoke) throw failure;
      }
    },
  };
}

async function withinTimeout(run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error(`onRevoke ran longer than ${UPSTREAM_REVOKE_TIMEOUT_MS} ms`), {
        name: 'TimeoutError',
      });
      controller.abort(error);
      reject(error);
    }, UPSTREAM_REVOKE_TIMEOUT_MS);
  });
  try {
    await Promise.race([run(controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
