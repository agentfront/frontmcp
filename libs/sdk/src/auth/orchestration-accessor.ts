import {
  deriveAuthorizationId,
  OrchestratedAuthorization,
  type OrchestratedProviderState,
  type OrchestratedTokenStore,
  type TokenRefreshCallback,
} from '@frontmcp/auth';
import { ORCHESTRATED_AUTH_ACCESSOR, OrchestratedAuthAccessorAdapter } from '@frontmcp/auth/schemas';

/** The user of a verified token, as an orchestrated authorization names it. */
export interface OrchestratedUser {
  sub?: string;
  name?: string;
  email?: string;
  picture?: string;
  exp?: number;
}

/**
 * Build a live {@link OrchestratedAuthAccessorAdapter} for a verified caller
 * and register it under {@link ORCHESTRATED_AUTH_ACCESSOR} so tools can read
 * upstream provider tokens via `this.orchestration.getToken(id)`.
 *
 * `session:verify` returns a lightweight authorization (`{ token, user, … }`)
 * rather than a full OrchestratedAuthorization, so we reconstruct one here from
 * the verified JWT + the primary auth's encrypted token store (the same store
 * the federated provider-callback flow wrote upstream tokens into, keyed by
 * `deriveAuthorizationId(token)`). No-op unless the scope is in orchestrated
 * mode with a token store and a non-empty bearer token — so public/transparent
 * and anonymous requests are unaffected.
 *
 * Security: tokens stay server-side and AES-GCM-encrypted at rest; only the
 * non-PII provider ids are read here to project the authorization.
 */
export async function bindOrchestrationAccessor(
  scope: { auth?: unknown },
  ctx: { setContextToken: (token: unknown, instance: unknown) => void },
  token: string | undefined,
  user: OrchestratedUser,
  onUnreadProviders: (error: unknown) => void,
): Promise<void> {
  const auth = scope.auth as
    | {
        orchestratedTokenStore?: OrchestratedTokenStore;
        options?: { mode?: string };
        providerTokenRefresher?: () => TokenRefreshCallback | undefined;
        remoteProviderId?: string;
      }
    | undefined;
  // Only local/remote (orchestrated) modes carry an upstream token store.
  const mode = auth?.options?.mode;
  const isOrchestrated = mode === 'local' || mode === 'remote';
  if (!token || !auth?.orchestratedTokenStore || !isOrchestrated) {
    return;
  }

  const tokenStore = auth.orchestratedTokenStore;

  // Load the providers the user linked (written by the federated flow under
  // the same authorization id). Failure to read must not break the request.
  let providers: Record<string, OrchestratedProviderState> | undefined;
  try {
    const authorizationId = deriveAuthorizationId(token);
    const providerIds = await tokenStore.getProviderIds(authorizationId);
    providers = Object.fromEntries(providerIds.map((id) => [id, { id }]));
  } catch (error) {
    onUnreadProviders(error);
  }

  const authorization = OrchestratedAuthorization.create({
    token,
    user: { sub: user.sub ?? 'unknown', name: user.name, email: user.email, picture: user.picture },
    expiresAt: user.exp ? user.exp * 1000 : undefined,
    tokenStore,
    // An expired provider token is renewed with its refresh token (`refresh`).
    onTokenRefresh: auth.providerTokenRefresher?.(),
    providers,
    // Remote mode has one provider, so `getToken()` without an id means it.
    ...(mode === 'remote' && auth.remoteProviderId ? { primaryProviderId: auth.remoteProviderId } : {}),
  });

  ctx.setContextToken(ORCHESTRATED_AUTH_ACCESSOR, new OrchestratedAuthAccessorAdapter(authorization));
}
