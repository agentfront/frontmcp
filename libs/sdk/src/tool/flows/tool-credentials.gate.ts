/**
 * Tool credential gate (call-tool flow `checkToolCredentials` stage).
 *
 * Reads a tool's normalized `authProviders` and, for every provider declared
 * `required: true` (the default), determines whether a credential is available
 * for the CURRENT authenticated session. Providers whose credential is missing
 * are reported back to the stage, which aborts the call before `execute()` runs.
 *
 * Availability is checked against whichever credential accessor is wired into
 * the running scope — both are resolved defensively:
 *
 *  1. {@link AUTH_PROVIDERS_ACCESSOR} — the documented `this.authProviders`
 *     vault. `accessor.get(name)` triggers a vault/factory load (so a lazily
 *     acquirable credential is honored, matching "loaded before execute()")
 *     and yields `ResolvedCredential | null`.
 *  2. {@link CREDENTIALS_ACCESSOR} — the per-session `this.credentials` vault
 *     (local/remote auth modes). `accessor.requireConnect({ key })` reports
 *     `connected` and, when absent, returns a framework-signed `resumeUrl` we
 *     surface as the `authUrl`, or `signInRequired` for a caller that isn't
 *     signed in.
 *     When neither has the credential and the provider declares `connect`, the provider's connect page
 *     ({@link AUTH_PROVIDERS_CONNECT}) gives the `authUrl` instead, in every auth mode.
 *
 * When NEITHER accessor is configured (public mode, no auth, or the vault
 * subsystem simply isn't enabled), the gate reports "no checker" and the stage
 * skips entirely — preserving the pre-existing call-tool behavior exactly.
 *
 * The error answers itself (see `toMcpAnswer`): a client that declared URL-mode
 * elicitation is asked to open each missing provider's connect page, and any
 * other client gets an `isError` result telling the model what to ask the user.
 * Where a link asks for a confirmation code that only a URL elicitation would show (links bound to no browser), a
 * client that can show a form is shown the code that way first, and the result then gives the model the link (#1849).
 */
import {
  AUTH_PROVIDERS_ACCESSOR,
  credentialNameOf,
  CREDENTIALS_ACCESSOR,
  CredentialStoreUnavailableError,
} from '@frontmcp/auth';
import type { Token } from '@frontmcp/di';

import { AUTH_PROVIDERS_CONNECT, type AuthProvidersConnect } from '../../auth/vault/auth-providers.connect';
import type { NormalizedToolAuthProvider } from '../../common/metadata/tool.metadata';
import { FRONTMCP_CONTEXT } from '../../context/frontmcp-context.provider';
import { isInputRequired, ToolCredentialsRequiredError } from '../../errors';

/** Outcome for a single required provider whose credential is unavailable. */
export interface MissingProvider {
  /** Provider id (the credential key / registered provider name), as `<provider>:<connection>` for a named connection. */
  name: string;
  /** Best-effort connect/authorize URL to (re)authorize, if resolvable; it asks for no confirmation code. */
  authUrl?: string;
  /** Set when the caller has to sign in to this server before it can connect the provider. */
  signInRequired?: true;
  /** The connect page that asks for a confirmation code, and the code: only the page's URL elicitation opens it (#1694). */
  confirmation?: { url: string; code: string };
}

/** Result of evaluating the credential gate for a tool. */
export interface CredentialGateResult {
  /**
   * `true` when a credential accessor was available and the providers were
   * actually evaluated; `false` when no accessor is configured (gate skipped).
   */
  evaluated: boolean;
  /** Required providers whose credential was not available. */
  missing: MissingProvider[];
}

/** Minimal shape of the documented `this.authProviders` accessor we depend on. */
interface AuthProvidersLike {
  get(name: string, options?: { connection?: string }): Promise<unknown | null>;
}

/** The connect pages of the caller, and how its client is shown a confirmation code, when it can be. */
interface ConnectPages {
  linkFor(name: string, connection?: string): ReturnType<AuthProvidersConnect['linkFor']>;
  showCode?(page: { provider: string; code: string; key: string }): Promise<boolean>;
}

/** How the gate runs: the tool it gates, and whether it may ask the client (not in a task's background run). */
export interface CredentialGateOptions {
  toolId?: string;
  askClient?: boolean;
}

/** Minimal shape of the wired `this.credentials` accessor we depend on. */
interface CredentialsLike {
  requireConnect(options: { key: string }): Promise<{ connected: boolean; resumeUrl?: string; signInRequired?: true }>;
}

function isAuthProvidersLike(v: unknown): v is AuthProvidersLike {
  return typeof v === 'object' && v !== null && typeof (v as AuthProvidersLike).get === 'function';
}

function isCredentialsLike(v: unknown): v is CredentialsLike {
  return typeof v === 'object' && v !== null && typeof (v as CredentialsLike).requireConnect === 'function';
}

/**
 * Evaluate the credential gate for a tool's normalized auth providers.
 *
 * @param providers - normalized auth-provider refs (defaults already applied).
 * @param tryGet - defensive DI resolver (e.g. the tool context's `tryGet`) that
 *   returns `undefined` (rather than throwing) when a token is not registered
 *   or is out of scope. This lets the gate transparently skip when no
 *   credential accessor is wired.
 * @returns whether the gate was evaluated and which required providers are missing.
 */
export async function evaluateToolCredentialGate(
  providers: NormalizedToolAuthProvider[],
  tryGet: <T>(token: Token<T>) => T | undefined,
  options: CredentialGateOptions = {},
): Promise<CredentialGateResult> {
  const required = providers.filter((p) => p.required);
  if (required.length === 0) {
    // Nothing to gate (no required providers) — but this is still "no work",
    // not "no accessor". Report evaluated:true with no missing entries.
    return { evaluated: true, missing: [] };
  }

  const authProviders = resolveAccessor<AuthProvidersLike>(tryGet, AUTH_PROVIDERS_ACCESSOR, isAuthProvidersLike);
  const credentials = resolveAccessor<CredentialsLike>(tryGet, CREDENTIALS_ACCESSOR, isCredentialsLike);

  // No credential accessor wired anywhere → cannot gate; preserve legacy behavior.
  if (!authProviders && !credentials) {
    return { evaluated: false, missing: [] };
  }

  const connectPages = connectPagesOf(tryGet, options);
  const missing: MissingProvider[] = [];
  // On 2026-07-28 each code shown is a question of its own; the last signal asks all of them in one round
  let inputRequired: unknown;
  for (const provider of required) {
    try {
      const missingProvider = await missingProviderOf(provider, authProviders, credentials, connectPages);
      if (missingProvider) missing.push(missingProvider);
    } catch (error) {
      if (!isInputRequired(error)) throw error;
      inputRequired = error;
    }
  }
  if (inputRequired) throw inputRequired;

  return { evaluated: true, missing };
}

/** The connect page of a provider for the caller, when a provider declares `connect`. */
function connectPagesOf(
  tryGet: <T>(token: Token<T>) => T | undefined,
  options: CredentialGateOptions,
): ConnectPages | undefined {
  const connect = tryGet(AUTH_PROVIDERS_CONNECT);
  if (!connect) return undefined;
  const context = tryGet(FRONTMCP_CONTEXT);
  const { toolId, askClient } = options;
  return {
    linkFor: (name, connection) => connect.linkFor(name, context, connection),
    ...(context &&
      askClient &&
      toolId !== undefined && {
        showCode: (page) => connect.showConfirmationCode(context, { ...page, toolId }),
      }),
  };
}

/**
 * Resolve an accessor defensively via a `tryGet`-style resolver, returning
 * undefined when the token is not wired or the resolved value doesn't match
 * the expected accessor shape.
 */
function resolveAccessor<T>(
  tryGet: <R>(token: Token<R>) => R | undefined,
  token: Token<unknown>,
  guard: (v: unknown) => v is T,
): T | undefined {
  const value = tryGet(token as Token<unknown>);
  return guard(value) ? value : undefined;
}

/**
 * The provider when its credential is unavailable (undefined when available), preferring the documented
 * `this.authProviders` vault and falling back to the `this.credentials` vault (which also yields a connect URL, or
 * says the caller has to sign in, when absent). A named connection is looked for in `this.authProviders` only.
 */
async function missingProviderOf(
  provider: Pick<NormalizedToolAuthProvider, 'name' | 'connection'>,
  authProviders: AuthProvidersLike | undefined,
  credentials: CredentialsLike | undefined,
  connectPages: ConnectPages | undefined,
): Promise<MissingProvider | undefined> {
  const { connection } = provider;
  const name = credentialNameOf(provider.name, connection);
  // 1. authProviders vault — get() triggers load; non-null ⇒ available.
  if (authProviders) {
    try {
      const resolved = await authProviders.get(provider.name, connection === undefined ? undefined : { connection });
      if (resolved) {
        return undefined;
      }
    } catch (error) {
      // A store that can't be read (onStoreError: 'fail') fails the call; any other failure falls through
      if (error instanceof CredentialStoreUnavailableError) throw error;
    }
  }

  // 2. credentials vault — requireConnect reports connectivity + a resume URL.
  let viaCredentials: MissingProvider | undefined;
  if (credentials && connection === undefined) {
    try {
      const res = await credentials.requireConnect({ key: name });
      if (res.connected) {
        return undefined;
      }
      viaCredentials = {
        name,
        ...(res.resumeUrl ? { authUrl: res.resumeUrl } : {}),
        ...(res.signInRequired ? { signInRequired: true } : {}),
      };
    } catch {
      // Resolver failure ⇒ treat as unavailable with no URL.
      viaCredentials = { name };
    }
  }

  // 3. The provider's connect page, for a caller connected by neither
  const connectPage = connectPages?.linkFor(provider.name, connection);
  if (connectPage && 'url' in connectPage) {
    const { url, confirmationCode, codeFreeUrl, codeKey } = connectPage;
    if (confirmationCode === undefined) return { name, authUrl: url };
    const shown = codeKey && (await connectPages?.showCode?.({ provider: name, code: confirmationCode, key: codeKey }));
    if (shown) return { name, authUrl: url };
    return { name, ...(codeFreeUrl && { authUrl: codeFreeUrl }), confirmation: { url, code: confirmationCode } };
  }
  if (connectPage) return { name, signInRequired: true };
  if (viaCredentials) return viaCredentials;

  // authProviders existed but returned null and no credentials fallback.
  return { name };
}

/**
 * The error a call missing these credentials answers with: every missing provider id, each one's connect URL (the
 * first is `authUrl`), and whether the caller has to sign in first.
 */
export function credentialsRequiredErrorOf(toolId: string, missing: MissingProvider[]): ToolCredentialsRequiredError {
  const authUrls = Object.fromEntries(
    missing.flatMap((provider) => (provider.authUrl ? [[provider.name, provider.authUrl] as const] : [])),
  );
  const confirmations = Object.fromEntries(
    missing.flatMap((provider) => (provider.confirmation ? [[provider.name, provider.confirmation] as const] : [])),
  );
  return new ToolCredentialsRequiredError({
    toolId,
    providers: missing.map((provider) => provider.name),
    authUrls,
    confirmations,
    signInRequired: missing.some((provider) => provider.signInRequired),
  });
}
