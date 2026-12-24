// file: plugins/plugin-skilled-openapi/src/executor/connected-credential.ts
//
// The caller's own credential for an auth provider, read from the vaults `@Tool({ authProviders })` reads.

import {
  AUTH_PROVIDERS_ACCESSOR,
  CredentialOriginNotAllowedError,
  CREDENTIALS_ACCESSOR,
  isCredentialOriginAllowed,
  type AuthProvidersAccessor,
  type Credential,
  type CredentialOriginsSource,
} from '@frontmcp/auth';
import { type Token } from '@frontmcp/di';
import { PublicMcpError, ToolCredentialsRequiredError } from '@frontmcp/sdk';

/** The context-scoped providers of the tool call, and the tool's name for the error a missing credential raises. */
interface CallerVaultLookup {
  tryGet<T>(token: Token<T>): T | undefined;
  metadata: { name: string };
}

/**
 * The secret of the credential the caller connected as `provider`: from the auth providers vault
 * (`this.authProviders`), else the session credential vault (`this.credentials`). A caller who has none gets a
 * `ToolCredentialsRequiredError`, with the session vault's connect URL as `authUrl` when it has one, or
 * `signInRequired` when the caller isn't signed in. The client is asked to open the page (URL-mode elicitation), or the
 * model is told to ask the user to (an `isError` result); the code of a page that asks for one goes to the client, which
 * shows it to the user before the model gets the link. The error's `message` never holds the URL, because the message
 * reaches workflow errors and the audit log; only the answer the caller receives carries it. `onWildcardOrigin` is called
 * for a service that a wildcard entry of the provider's `origins` allows, which may not be at a private address.
 *
 * @throws CredentialOriginNotAllowedError when the provider lists `origins` and `serviceBaseUrl` is on none of them
 */
export async function connectedCredentialOf(
  provider: string,
  toolCall: CallerVaultLookup,
  serviceBaseUrl: string,
  onWildcardOrigin?: () => void,
): Promise<string> {
  const authProviders: (AuthProvidersAccessor & Partial<CredentialOriginsSource>) | undefined =
    toolCall.tryGet(AUTH_PROVIDERS_ACCESSOR);
  const origins = authProviders?.originsOf?.(provider);
  if (origins && !isCredentialOriginAllowed(serviceBaseUrl, origins)) {
    throw new CredentialOriginNotAllowedError(provider, new URL(serviceBaseUrl).origin);
  }
  if (origins && !origins.includes(new URL(serviceBaseUrl).origin)) onWildcardOrigin?.();
  const resolved = await authProviders?.get(provider);
  if (resolved) return secretOf(resolved.credential, provider);

  const connection = await toolCall.tryGet(CREDENTIALS_ACCESSOR)?.requireConnect({ key: provider });
  if (connection?.connected) return connection.credential.secret;

  const url = connection?.resumeUrl || undefined;
  const code = connection?.confirmation?.code;
  throw new ToolCredentialsRequiredError({
    toolId: toolCall.metadata.name,
    providers: [provider],
    ...(url && code ? { confirmations: { [provider]: { url, code } } } : { authUrl: url }),
    signInRequired: connection?.signInRequired,
  });
}

function secretOf(credential: Credential, provider: string): string {
  switch (credential.type) {
    case 'oauth':
    case 'oauth_pkce':
      return credential.accessToken;
    case 'bearer':
      return credential.token;
    case 'api_key':
      return credential.key;
    default:
      throw new PublicMcpError(
        `the "${provider}" credential is a ${credential.type} credential, which an auth binding can't send`,
      );
  }
}
