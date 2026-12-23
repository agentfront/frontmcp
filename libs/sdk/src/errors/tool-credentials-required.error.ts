/**
 * Tool Credentials Required Error
 *
 * Thrown by the `checkToolCredentials` stage of the call-tool flow when a tool
 * declares one or more `authProviders` with `required: true` (the default) and
 * the credential for at least one of them is NOT available for the current
 * authenticated session. A tool or plugin may also throw it, or pass it to
 * `this.fail()`: the answer is the same.
 *
 * This is the TOOL-LEVEL credential gate — distinct from {@link AuthorizationRequiredError},
 * which gates at the APP level (progressive app authorization). A tool can be
 * reachable (its app authorized) yet still miss a per-provider credential; this
 * error covers that case and aborts the call BEFORE `execute()` runs.
 *
 * The user has to act, so the answer reaches the user (see `toMcpAnswer`):
 * - a client that declared URL-mode elicitation is asked to open each provider's connect page: JSON-RPC `-32042`
 *   (URLElicitationRequiredError) on 2025-11-25, an `input_required` result on 2026-07-28;
 * - otherwise `tools/call` answers an `isError` result whose text tells the model what to ask the user
 *   (`Connect github to use deploy_app: <authUrl>`, or a sign-in sentence for a caller that isn't signed in), and
 *   other methods `-32003`; both carry `{ tool, providers, authUrl?, signInRequired? }` next to the contract's fields.
 *
 * In local and remote mode the connect link opens only in a browser signed in to the server as its user (#1694), so the
 * model may pass it on. It still stays out of the error's `message`, which reaches logs, workflow errors and audit
 * trails: only the public message adds it. Where no signed-in browser binds the link, its page asks for a confirmation
 * code (unless `authProvidersVault.confirmationCode` is `false`): a provider's URL elicitation shows the code, and the
 * model gets the link only after a form elicitation showed the code and the user accepted it (#1849), both from the
 * call-tool gate and for an error with `confirmations` that `execute()` throws. With `confirmationCode: true` a bound
 * link's URL elicitation asks for a code too; the link the model reads there asks for none, so an answer that asks the
 * client nothing (a retry that already carries its answer, another provider without a page, a task) still gives a page
 * the user can complete.
 */
import { isAbsoluteHttpUrl, withLink } from './authorization-required.error';
import { MCP_ERROR_CODES, PublicMcpError, type UrlElicitation } from './mcp.error';

/** The fields a client reads in the error's `_meta` (an `isError` result) or `data` (a JSON-RPC error). */
export type ToolCredentialsRequiredData = {
  /** The tool that required the missing credential(s). */
  tool: string;
  /** Provider id(s) whose credential is required but unavailable; a named connection as `<provider>:<connection>`. */
  providers: string[];
  /** Framework-signed connect URL of the first provider without a credential. */
  authUrl?: string;
  /** Set when the caller isn't signed in: it signs in to this server first, so no connect URL is given. */
  signInRequired?: true;
};

export class ToolCredentialsRequiredError extends PublicMcpError {
  /** `-32003` outside `tools/call` for a client without URL-mode elicitation (never `-32001`). */
  readonly mcpErrorCode = MCP_ERROR_CODES.FORBIDDEN;

  /** Tool id that triggered the gate. */
  readonly toolId: string;

  /** Provider id(s) whose credential is required but missing; a named connection as `<provider>:<connection>`. */
  readonly providers: string[];

  /** Connect/authorize URL to (re)authorize the provider(s), if resolvable. */
  readonly authUrl?: string;

  /** The connect page of each provider, where known (a URL-mode elicitation asks for every one). */
  readonly authUrls: Readonly<Record<string, string>>;

  /** Whether the caller has to sign in to this server before it can connect the provider(s). */
  readonly signInRequired: boolean;

  /**
   * The connect page each provider's URL elicitation opens instead of its `authUrls` one, and the confirmation code it
   * asks for, which only that elicitation shows (#1694).
   */
  declare readonly confirmations: Readonly<Record<string, { url: string; code: string }>>;

  constructor(params: {
    toolId: string;
    providers: string[];
    authUrl?: string;
    /** The connect page of each provider; `authUrl` defaults to the first one. */
    authUrls?: Record<string, string>;
    /** Where a provider's URL elicitation opens a page that asks for a confirmation code: that page and its code. */
    confirmations?: Record<string, { url: string; code: string }>;
    signInRequired?: boolean;
    message?: string;
  }) {
    super(params.message || defaultMessageOf(params), 'TOOL_CREDENTIALS_REQUIRED', 401);
    this.toolId = params.toolId;
    this.providers = params.providers;
    this.authUrls = Object.assign(Object.create(null) as Record<string, string>, params.authUrls);
    this.authUrl = params.authUrl ?? params.providers.map((provider) => this.authUrls[provider]).find(Boolean);
    this.signInRequired = params.signInRequired === true;
    // Not enumerable, so an error serialized into a log never carries a code
    Object.defineProperty(this, 'confirmations', {
      value: Object.assign(Object.create(null) as Record<string, { url: string; code: string }>, params.confirmations),
      enumerable: false,
    });
  }

  /**
   * What the model reads and tells the user: the message, with the connect page when there is one, and what to do about
   * a page whose link is given only with the confirmation code it asks for.
   */
  override getPublicMessage(): string {
    if (this.signInRequired) return this.message;
    const message = this.authUrl ? withLink(this.message, this.authUrl) : this.message;
    const withoutLink = this.providersWithoutLink();
    return withoutLink.length === 0 ? message : `${message}\n${codeNotShownText(withoutLink)}`;
  }

  /**
   * The providers whose page asks for a confirmation code, so that the model gets no link to it yet.
   *
   * @internal
   */
  providersWithoutLink(): string[] {
    if (this.signInRequired || (this.authUrl && this.providers.length === 1)) return [];
    return this.providers.filter((provider) => this.confirmations[provider] && !this.authUrls[provider]);
  }

  /**
   * This error, under the same id, with the links to the pages of `providers` that ask for a confirmation code: once
   * the user was shown it.
   *
   * @internal
   */
  withLinksOf(providers: string[]): ToolCredentialsRequiredError {
    const confirmations = { ...this.confirmations };
    const authUrls = { ...this.authUrls };
    for (const provider of providers) {
      authUrls[provider] = this.confirmations[provider].url;
      delete confirmations[provider];
    }
    const linked = new ToolCredentialsRequiredError({
      toolId: this.toolId,
      providers: this.providers,
      authUrls,
      authUrl: this.providers.map((provider) => authUrls[provider]).find(Boolean) ?? this.authUrl,
      confirmations,
      signInRequired: this.signInRequired,
      message: this.message,
    });
    linked.errorId = this.errorId;
    return linked;
  }

  override getTelemetryMessage(): string {
    return this.message;
  }

  override publicData(): ToolCredentialsRequiredData {
    return {
      tool: this.toolId,
      providers: this.providers,
      ...(this.authUrl && !this.signInRequired ? { authUrl: this.authUrl } : {}),
      ...(this.signInRequired ? { signInRequired: true as const } : {}),
    };
  }

  /**
   * Each provider's connect page, asked of a client that declared URL-mode elicitation. None when the caller has to
   * sign in first, or when a provider has no absolute connect URL (the `isError` result tells the model instead).
   */
  urlElicitations(): UrlElicitation[] {
    if (this.signInRequired) return [];
    const pages = this.providers.map((provider) => ({
      provider,
      url:
        this.confirmations[provider]?.url ??
        this.authUrls[provider] ??
        (this.providers.length === 1 ? this.authUrl : undefined),
    }));
    if (pages.some((page) => !page.url || !isAbsoluteHttpUrl(page.url))) return [];
    return pages.map(({ provider, url }) => {
      const confirmation = this.confirmations[provider];
      const message = `Connect ${provider} to continue: tool "${this.toolId}" needs it.`;
      return {
        key: `connect-${provider}`,
        url: url as string,
        message: confirmation ? `${message} The page asks for this confirmation code: ${confirmation.code}` : message,
      };
    });
  }

  /**
   * The error a `-32042` answer carries next to the URL elicitations it lists: under the same id, it names the pages
   * they open, which ask for the confirmation code, rather than the ones that ask for none.
   */
  urlElicitationError(): ToolCredentialsRequiredError {
    const confirmed = Object.keys(this.confirmations);
    return confirmed.length === 0 ? this : this.withLinksOf(confirmed);
  }
}

/** What a user can do about connect pages whose confirmation code this answer can't show: never a code or a link. */
function codeNotShownText(providers: string[]): string {
  return (
    `The connect page of ${providers.join(' and ')} asks for a confirmation code, which the MCP client shows the user ` +
    'by elicitation, so this answer gives no link to it. Once the user has connected there, or to have the code shown, ' +
    'run the tool again. If the client shows nothing, use one that supports elicitation, or ask the administrator of ' +
    'this server.'
  );
}

function defaultMessageOf(params: { toolId: string; providers: string[]; signInRequired?: boolean }): string {
  const providerList = params.providers.join(' and ');
  if (params.signInRequired) return `Sign in to this server, then connect ${providerList} to use ${params.toolId}.`;
  return `Connect ${providerList} to use ${params.toolId}.`;
}
