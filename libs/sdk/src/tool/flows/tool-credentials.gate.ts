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
 * Where a link asks for a confirmation code that only a URL elicitation would show (links bound to no browser, of
 * either page), a client that can show a form is shown the code that way first, and the result then gives the model the
 * link (#1849); without that, the result has no link.
 */
import {
  AUTH_PROVIDERS_ACCESSOR,
  credentialNameOf,
  CREDENTIALS_ACCESSOR,
  CredentialStoreUnavailableError,
} from '@frontmcp/auth';
import type { Token } from '@frontmcp/di';
import { sha256Hex } from '@frontmcp/utils';

import {
  AUTH_PROVIDERS_CONNECT,
  connectCodeKeyOf,
  connectLinksUsableUntil,
  type AuthProvidersConnect,
  type ConnectCodePrompt,
} from '../../auth/vault/auth-providers.connect';
import type { NormalizedToolAuthProvider } from '../../common/metadata/tool.metadata';
import type { MrtrExchangeRef } from '../../context/frontmcp-context';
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

/** The connect page of a provider for the caller, when the provider declares `connect`. */
type ConnectPageOf = (name: string, connection?: string) => ReturnType<AuthProvidersConnect['linkFor']>;

/** The connect page a missing credential is connected on: its link, and what a link that asks for a code needs. */
type ConnectPage = Extract<ReturnType<AuthProvidersConnect['linkFor']>, { url: string }>;

/** How the gate runs. */
export interface CredentialGateOptions {
  /** Shows the client's user a confirmation code; absent where that can't be asked, as in a task's background run. */
  showCode?: ConnectCodePrompt;
}

/** Minimal shape of the wired `this.credentials` accessor we depend on. */
interface CredentialsLike {
  requireConnect(options: { key: string }): Promise<{
    connected: boolean;
    resumeUrl?: string;
    confirmation?: { code: string; linkId: string };
    signInRequired?: true;
  }>;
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

  const connect = tryGet(AUTH_PROVIDERS_CONNECT);
  const connectPageOf: ConnectPageOf | undefined =
    connect && ((name, connection) => connect.linkFor(name, tryGet(FRONTMCP_CONTEXT), connection));
  const missing: MissingProvider[] = [];
  // On 2026-07-28 each code shown is a question of its own; the last signal asks all of them in one round
  let inputRequired: unknown;
  for (const provider of required) {
    try {
      const missingProvider = await missingProviderOf(provider, authProviders, credentials, connectPageOf, options);
      if (missingProvider) missing.push(missingProvider);
    } catch (error) {
      if (!isInputRequired(error)) throw error;
      inputRequired = error;
    }
  }
  if (inputRequired) throw inputRequired;

  return { evaluated: true, missing };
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
  connectPageOf: ConnectPageOf | undefined,
  options: CredentialGateOptions,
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
  let viaCredentials: ConnectPage | { signInRequired?: true } | undefined;
  if (credentials && connection === undefined) {
    try {
      const res = await credentials.requireConnect({ key: name });
      if (res.connected) {
        return undefined;
      }
      const { resumeUrl, confirmation } = res;
      viaCredentials = resumeUrl
        ? {
            url: resumeUrl,
            ...(confirmation && {
              confirmationCode: confirmation.code,
              codeKey: connectCodeKeyOf(name, confirmation.linkId),
            }),
          }
        : { signInRequired: res.signInRequired };
    } catch {
      // Resolver failure ⇒ treat as unavailable with no URL.
      viaCredentials = undefined;
    }
  }

  // 3. The provider's connect page, for a caller connected by neither
  const connectPage = connectPageOf?.(provider.name, connection) ?? viaCredentials;
  if (!connectPage || !('url' in connectPage)) {
    return { name, ...(connectPage?.signInRequired && { signInRequired: true }) };
  }
  return missingWithPage(name, connectPage, options.showCode);
}

/**
 * A missing provider with its connect page. The link of a page that asks for a confirmation code is given to the model
 * (`authUrl`) only once the user was shown the code; otherwise it goes with the code, to the page's URL elicitation.
 */
async function missingWithPage(
  name: string,
  { url, confirmationCode, codeFreeUrl, codeKey }: ConnectPage,
  showCode: ConnectCodePrompt | undefined,
): Promise<MissingProvider> {
  if (confirmationCode === undefined) return { name, authUrl: url };
  if (codeKey && (await showCode?.({ provider: name, code: confirmationCode, key: codeKey }))) {
    return { name, authUrl: url };
  }
  return { name, ...(codeFreeUrl && { authUrl: codeFreeUrl }), confirmation: { url, code: confirmationCode } };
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

/** What a round carries to its retry: the refusal whose codes it asks to show, without the codes. */
const CODES_ASKED = 'connect-codes';

/** The question that shows the code of a refusal's page. */
const codeKeyOf = (refusal: ToolCredentialsRequiredError, provider: string) =>
  connectCodeKeyOf(provider, sha256Hex(refusal.confirmations[provider].url));

/**
 * The answer of a tool that threw the refusal itself, with pages that ask for a confirmation code: the user is shown
 * each code, and the model gets the links of those the user accepted. On 2026-07-28 it asks first, by the signal it
 * throws, and {@link answeredRefusalOf} gives the retry the same refusal.
 */
export async function withCodesShown(
  refusal: ToolCredentialsRequiredError,
  showCode: ConnectCodePrompt,
  exchange: MrtrExchangeRef | undefined,
): Promise<ToolCredentialsRequiredError> {
  const { toolId, providers, authUrl, authUrls, message } = refusal;
  const confirmations = Object.fromEntries(
    Object.entries(refusal.confirmations).map(([provider, { url }]) => [provider, { url, code: '' }]),
  );
  const links = Object.values(confirmations).map(({ url }) => url);
  const usableUntil = connectLinksUsableUntil([
    ...links,
    ...Object.values(authUrls ?? {}),
    ...(authUrl ? [authUrl] : []),
  ]);
  const carried = { toolId, providers, authUrl, authUrls, message, confirmations, usableUntil };
  exchange?.carry?.(CODES_ASKED, JSON.stringify(carried));
  const shown: string[] = [];
  let inputRequired: unknown;
  for (const provider of refusal.providersWithoutLink()) {
    const { code } = refusal.confirmations[provider];
    try {
      if (await showCode({ provider, code, key: codeKeyOf(refusal, provider) })) shown.push(provider);
    } catch (error) {
      if (!isInputRequired(error)) throw error;
      inputRequired = error;
    }
  }
  if (inputRequired) throw inputRequired;
  return refusal.withLinksOf(shown);
}

/**
 * The refusal the previous round of a 2026-07-28 call asked to show the codes of, when the retry answers each question:
 * the tool does not run again to throw it. Its codes are not carried, so a retry that leaves one open runs the tool, as
 * does one that comes when the links have almost expired.
 */
export function answeredRefusalOf(exchange: MrtrExchangeRef | undefined): ToolCredentialsRequiredError | undefined {
  const carried = exchange?.carried?.(CODES_ASKED);
  if (!exchange || carried === undefined) return undefined;
  exchange.carry?.(CODES_ASKED, undefined);
  if (exchange.supportsElicitation?.('url')) return undefined;
  const {
    usableUntil,
    ...params
  }: ConstructorParameters<typeof ToolCredentialsRequiredError>[0] & { usableUntil?: number } = JSON.parse(carried);
  if (usableUntil === undefined || Date.now() > usableUntil) return undefined;
  const refusal = new ToolCredentialsRequiredError(params);
  const answered = refusal
    .providersWithoutLink()
    .every((provider) => exchange.hasAnswer?.(codeKeyOf(refusal, provider)));
  return answered ? refusal : undefined;
}
