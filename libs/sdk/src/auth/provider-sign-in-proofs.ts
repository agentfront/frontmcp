import {
  deriveAuthorizationId,
  isOrchestratedMode,
  normalizeIssuer,
  providerSignInProof,
  type OrchestratedTokenStore,
  type ProviderSignInProof,
  type TokenRefreshCallback,
} from '@frontmcp/auth';

import type { ScopeEntry } from '../common';
import { AuthConfigurationError } from '../errors/mcp.error';
import { isManifestMode } from '../front-mcp/manifest-mode.flag';

/** An identity provider a remote app signs people in through, and this server's client there. */
export interface RemoteIdentityProvider {
  issuer: string;
  clientId: string;
}

/** What this server keeps of the sign-ins its people made through an identity provider, found by their access token. */
export interface SignInProofs {
  /** Why no sign-in through `idp` can ever be proven here, or undefined. */
  problem(idp: RemoteIdentityProvider): string | undefined;
  /** Whether the sign-in of `token` is still kept. */
  stands(idp: RemoteIdentityProvider, token: string): Promise<boolean>;
  /** What proves the sign-in of `token` at `idp`; undefined when the person has to sign in again. */
  proofOf(idp: RemoteIdentityProvider, token: string): Promise<ProviderSignInProof | undefined>;
}

/** The parts of a `local` or `remote` mode auth instance that keep its people's provider tokens. */
interface ProviderSignIns {
  options?: { mode?: string; providers?: ReadonlyArray<{ id: string }> };
  orchestratedTokenStore?: OrchestratedTokenStore;
  remoteProviderId?: string;
  getProviderConfig?: (providerId: string) => { issuer?: string; clientId: string } | undefined;
  providerTokenRefresher?: () => TokenRefreshCallback | undefined;
}

/** {@link SignInProofs} from the provider tokens the scope's auth keeps, read when they are needed. */
export function providerSignInProofs(scope: { auth?: unknown }): SignInProofs {
  const authOf = () => scope.auth as ProviderSignIns | undefined;
  const signInAt = (idp: RemoteIdentityProvider, token: string) => {
    const providerId = providerIdOf(authOf(), idp);
    return providerId === undefined ? undefined : { authorizationId: deriveAuthorizationId(token), providerId };
  };
  return {
    problem(idp) {
      const known = providerIdOf(authOf(), idp) !== undefined;
      return known ? undefined : `nobody signs in to this server through ${idp.issuer} with the client ${idp.clientId}`;
    },
    async stands(idp, token) {
      const signIn = signInAt(idp, token);
      const store = authOf()?.orchestratedTokenStore;
      return !!signIn && !!store && (await store.hasTokens(signIn.authorizationId, signIn.providerId));
    },
    async proofOf(idp, token) {
      const auth = authOf();
      const signIn = signInAt(idp, token);
      if (!auth?.orchestratedTokenStore || !signIn) return undefined;
      return providerSignInProof(auth.orchestratedTokenStore, signIn, idp.issuer, auth.providerTokenRefresher?.());
    },
  };
}

/** The provider people sign in through whose issuer and client are those of `idp`. */
function providerIdOf(auth: ProviderSignIns | undefined, idp: RemoteIdentityProvider): string | undefined {
  const ids = [auth?.remoteProviderId, ...(auth?.options?.providers ?? []).map(({ id }) => id)];
  return ids.find((id) => {
    const provider = id === undefined ? undefined : auth?.getProviderConfig?.(id);
    return (
      provider?.issuer !== undefined &&
      normalizeIssuer(provider.issuer) === normalizeIssuer(idp.issuer) &&
      provider.clientId === idp.clientId
    );
  });
}

/** Whether a remote app of the scope exchanges the ID tokens of people who sign in through the provider `issuer`. */
export function keepsProviderIdTokens(scope: Pick<ScopeEntry, 'apps' | 'auth'>, issuer: string | undefined): boolean {
  if (issuer === undefined || !scope.auth || !isOrchestratedMode(scope.auth.options)) return false;
  return scope.apps.getApps().some(({ metadata }) => {
    const remoteAuth = 'remoteAuth' in metadata ? metadata.remoteAuth : undefined;
    if (remoteAuth?.mode !== 'enterprise' || remoteAuth.subjectToken) return false;
    return normalizeIssuer(remoteAuth.idp.issuer) === normalizeIssuer(issuer);
  });
}

/**
 * Stops a server that nobody can ever use a remote app of with `remoteAuth: { mode: 'enterprise' }`.
 * @throws AuthConfigurationError which names the app and the option
 */
export function assertEnterpriseRemotes(scope: Pick<ScopeEntry, 'apps' | 'auth' | 'metadata'>): void {
  for (const { id, metadata } of scope.apps.getApps()) {
    const remoteAuth = 'remoteAuth' in metadata ? metadata.remoteAuth : undefined;
    if (remoteAuth?.mode !== 'enterprise') continue;
    if (!scope.auth || !isOrchestratedMode(scope.auth.options)) {
      throw new AuthConfigurationError(
        `Remote app "${id}": remoteAuth enterprise signs in the people who signed in to this server, which needs auth.mode "local" or "remote"`,
      );
    }
    // A build that only reads the server registers no provider
    if (remoteAuth.subjectToken || isManifestMode(scope.metadata)) continue;
    const problem = providerSignInProofs(scope).problem(remoteAuth.idp);
    if (problem) {
      throw new AuthConfigurationError(
        `Remote app "${id}": remoteAuth.idp must be the provider of auth, with the same client: ${problem}`,
        { suggestion: 'Set the issuer of the provider in auth, or give remoteAuth a subjectToken callback' },
      );
    }
  }
}
