/**
 * OAuth Connect Endpoint — GET|POST /oauth/connect (Checkpoint 3b)
 *
 * Mid-session add-credential flow reached via a FRAMEWORK-SIGNED resume URL that
 * `this.credentials.requireConnect({ key })` hands back when a credential is not
 * connected.
 *
 *   - GET  /oauth/connect?token=…  → verify the signed token, render a single
 *     add-credential field (reusing the 3a `login.fields` render surface).
 *   - POST /oauth/connect          → re-verify the token, re-invoke the
 *     configured `authenticate({ fields, resume: { sub, key, context } })`
 *     verifier, and ADDITIVELY store the returned credential into the user's
 *     vault, creating it when the signed subject has none yet (a sign-in that
 *     stored no credential, or a restart of an in-memory vault).
 *   - A link signed for an anonymous caller is refused on both: there is no
 *     signed-in subject to store a credential for.
 *   - A link to the connect page of an `authProvidersVault` provider that
 *     declares `connect` is served in every auth mode: its `connect.verify`
 *     turns the value into the user's credential, and the link works once.
 *   - In local and remote mode both pages open only in a browser that signed in to
 *     this server as the link's user (`auth.connect.requireSignedInBrowser`, #1694);
 *     elsewhere they answer 403 and the link stays usable. With the option off, both pages ask for a confirmation code.
 *
 * This is auth-internal: it lives on the existing OAuth flow surface (registered
 * by LocalPrimaryAuth), not via the public custom-route feature.
 */

import {
  buildConnectPage,
  buildConnectSuccessPage,
  builtInAuthPageHeaders,
  confirmationCodeMatches,
  ConnectLinkGuard,
  credentialUserOwner,
  escapeHtml,
  isAnonymousSubject,
  resumeOwnerOf,
  toLoginExtraFields,
  verifyCredentialResumeToken,
  type AuthenticateContext,
  type AuthenticateCredential,
  type AuthenticateResult,
  type ConnectLinkRefusal,
  type ConnectRefusalReason,
  type CredentialResumePayload,
  type LoginConfig,
  type LoginFieldConfig,
  type UserStoreOwner,
} from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';

import {
  enforceGlobalRateLimit,
  enforceIpFilter,
  Flow,
  FlowBase,
  HttpHtmlSchema,
  httpInputSchema,
  httpRespond,
  StageHookOf,
  type FlowPlan,
  type FlowRunOptions,
  type ServerRequest,
} from '../../common';
import { oauthBasePath } from '../../flows/flow.http-path';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';
import {
  AUTH_PROVIDERS_CONNECT,
  WRONG_CONFIRMATION_CODE,
  type AuthProvidersConnect,
  type AuthProvidersConnectLink,
} from '../vault/auth-providers.connect';
import { CREDENTIAL_CHANGES } from '../vault/credential-changes.token';
import { requestOpensConnectPage } from './signin-binding.utils';

const inputSchema = httpInputSchema;

const stateSchema = z.object({
  /** HTTP method ('GET' renders the form; 'POST' processes the submission). */
  method: z.string().optional(),
  /** The framework-signed resume token (from query on GET, body on POST). */
  token: z.string().optional(),
  /** Submitted field values (POST): the single credential field. */
  fields: z.record(z.string(), z.string()).optional(),
});

const outputSchema = HttpHtmlSchema;

const plan = {
  pre: ['checkIpFilter', 'acquireQuota', 'parseInput'],
  execute: ['handleConnect'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'oauth:connect': FlowRunOptions<
      OauthConnectFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'oauth:connect' as const;
const Stage = StageHookOf(name);

/** What the page says for each reason a connect link is refused. */
const LINK_REFUSAL_DESCRIPTIONS: Record<ConnectLinkRefusal, string> = {
  used: 'This connect link was already used. Run the tool again to get a new link.',
  exhausted: 'This connect link was tried too many times. Run the tool again to get a new link.',
  expired: 'This connect link expired. Run the tool again to get a new link.',
};

/** Reserved params that must never be treated as the credential field value. */
const RESERVED_CONNECT_PARAMS = new Set<string>(['token', 'csrf', 'action']);
/** The input of a provider's connect page: one name for every provider, so none takes a reserved name. */
const PROVIDER_CONNECT_FIELD = 'value';

/**
 * The input of the confirmation code a client showed with a connect page (#1694), named after the link, so that no
 * sign-in field or credential key has its name.
 */
const confirmationCodeInputOf = (linkId: string) =>
  toLoginExtraFields({
    [`confirmationCode-${linkId}`]: {
      type: 'text',
      label: 'Confirmation code',
      required: true,
      placeholder: 'XXXX-XXXX',
    },
  })[0];

/** What a provider connect page is named by: the provider, with its connection when the link names one (#1678). */
function connectedName(link: AuthProvidersConnectLink): string {
  return link.connection === undefined ? link.provider : `${link.provider} (${link.connection})`;
}

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
  middleware: {
    // No `method` → matches both GET (render) and POST (submit).
    path: '/oauth/connect',
  },
})
export default class OauthConnectFlow extends FlowBase<typeof name> {
  private logger = this.scope.logger.child('OauthConnectFlow');

  @Stage('checkIpFilter')
  async checkIpFilter() {
    enforceIpFilter(this.scope, this.tryGetContext()?.metadata.clientIp);
  }

  @Stage('acquireQuota')
  async acquireQuota() {
    await enforceGlobalRateLimit(this.scope, this.tryGetContext());
  }

  @Stage('parseInput')
  async parseInput() {
    const { request } = this.rawInput;
    const method = (request.method ?? 'GET').toUpperCase();

    // Token comes from the query on GET and from the body (or query) on POST.
    const queryToken = typeof request.query['token'] === 'string' ? (request.query['token'] as string) : undefined;
    const body = this.coerceBody(request);
    const bodyToken = typeof body['token'] === 'string' ? (body['token'] as string) : undefined;

    const fields = this.collectFields(request, body);

    this.state.set({ method, token: bodyToken ?? queryToken, fields });
  }

  @Stage('handleConnect')
  async handleConnect() {
    const { method, token, fields } = this.state;

    if (!token) {
      this.respond(this.htmlPage(this.renderError('invalid_request', 'Missing or invalid connect token.'), 400));
      return;
    }

    const connectPages = this.providerConnectPages();
    const connectLink = connectPages?.verify(token);
    if (connectPages && connectLink) {
      await this.handleProviderConnect(connectPages, connectLink, method, token, fields ?? {});
      return;
    }
    const expiredLink = connectPages?.expiredLink(token);
    if (expiredLink) this.noteConnect(expiredLink, 'expired');

    const localAuth = this.scope.auth as LocalPrimaryAuth;
    const payload = localAuth.secret ? this.verifyToken(token, localAuth) : null;
    if (!payload) {
      this.respond(
        this.htmlPage(
          this.renderError('invalid_token', 'This connect link is invalid or has expired. Please try again.'),
          400,
        ),
      );
      return;
    }

    if (isAnonymousSubject(payload.sub)) {
      this.respond(
        this.htmlPage(
          this.renderError(
            'login_required',
            'Connecting a credential needs a signed-in account. Sign in to this server, then run the tool again to get a new connect link.',
          ),
          403,
        ),
      );
      return;
    }

    if (this.refusedForBrowser(resumeOwnerOf(payload), payload.account)) return;

    const localOptions = localAuth.options as {
      login?: LoginConfig;
      authenticate?: (
        input: { fields: Record<string, string>; resume?: { sub: string; key: string; context?: string } },
        ctx: AuthenticateContext,
      ) => Promise<AuthenticateResult>;
    };

    // GET → render the single-field add-credential page.
    if (method === 'GET') {
      this.respond(this.htmlPage(this.renderConnectPage(payload, localOptions.login, token)));
      return;
    }
    // Only GET (render) and POST (submit) are supported — reject other verbs
    // instead of falling through to the render branch.
    if (method !== 'POST') {
      this.respond(this.htmlPage(this.renderError('invalid_request', 'Method not allowed. Use GET or POST.'), 405));
      return;
    }

    // POST → re-invoke authenticate() with the resume context, then additively
    // store the returned credential into the subject's vault.
    const authenticateFn = typeof localOptions.authenticate === 'function' ? localOptions.authenticate : undefined;
    if (!authenticateFn) {
      this.respond(
        this.htmlPage(this.renderError('server_error', 'Credential connect is not configured on this server.'), 500),
      );
      return;
    }

    // Each link is used once, and takes a few values at most, on every instance of the store
    const linkGuard = new ConnectLinkGuard(localAuth, 'credential-resume');
    const refused = await linkGuard.admit(payload);
    if (refused) {
      this.respond(this.htmlPage(this.renderError('invalid_token', LINK_REFUSAL_DESCRIPTIONS[refused]), 400));
      return;
    }

    const { [confirmationCodeInputOf(payload.jti).name]: confirmationCode = '', ...values } = fields ?? {};
    if (payload.confirm && !confirmationCodeMatches(localAuth.signingSecret, payload.jti, confirmationCode)) {
      this.respond(
        this.htmlPage(this.renderConnectPage(payload, localOptions.login, token, WRONG_CONFIRMATION_CODE), 200),
      );
      return;
    }

    const result = await this.runAuthenticate(authenticateFn, values, payload);
    if (!result.ok) {
      // Re-render the connect page with the verifier's error.
      this.respond(this.htmlPage(this.renderConnectPage(payload, localOptions.login, token, result.message), 200));
      return;
    }

    const credentials = Array.isArray(result.credentials) ? result.credentials : [];
    if (credentials.length === 0) {
      this.respond(
        this.htmlPage(this.renderError('invalid_request', 'No credential was returned. Please try again.'), 400),
      );
      return;
    }

    const storableCredentials = credentials.filter(isStorableCredential);
    if (storableCredentials.length === 0) {
      this.logger.warn('Connect produced no storable credentials (all returned entries were malformed)');
      this.respond(
        this.htmlPage(this.renderError('invalid_request', 'No valid credential was returned. Please try again.'), 400),
      );
      return;
    }

    const vault = localAuth.credentialVault;
    if (!vault) {
      this.respond(this.htmlPage(this.renderError('server_error', 'Credential storage is not configured.'), 500));
      return;
    }

    const unredeemable = await linkGuard.redeem(payload);
    if (unredeemable) {
      this.respond(this.htmlPage(this.renderError('invalid_token', LINK_REFUSAL_DESCRIPTIONS[unredeemable]), 400));
      return;
    }

    await vault.add(resumeOwnerOf(payload), storableCredentials);

    this.logger.info(`Connected ${storableCredentials.length} credential(s) mid-session for key "${payload.key}"`);

    // Fire a resources/updated notification when applicable (best-effort). This
    // lets connected clients know session-scoped resources may have changed.
    this.notifyResourcesUpdated(payload.key);

    this.respond(this.htmlPage(buildConnectSuccessPage({ key: payload.key })));
  }

  /** The connect pages of the `authProvidersVault` providers that declare `connect`, when one does. */
  private providerConnectPages(): AuthProvidersConnect | undefined {
    try {
      return this.get(AUTH_PROVIDERS_CONNECT);
    } catch {
      return undefined;
    }
  }

  /** The connect page of an `authProvidersVault` provider: GET renders it, POST keeps the credential `verify` gives. */
  private async handleProviderConnect(
    connectPages: AuthProvidersConnect,
    link: AuthProvidersConnectLink,
    method: string | undefined,
    token: string,
    fields: Record<string, string>,
  ): Promise<void> {
    const render = (error?: string) =>
      this.htmlPage(
        buildConnectPage({
          token,
          field: toLoginExtraFields({
            [PROVIDER_CONNECT_FIELD]: {
              type: 'password',
              label: connectPages.labelOf(link),
              required: true,
              placeholder: 'Enter value',
            },
          })[0],
          ...(link.confirm && { codeField: confirmationCodeInputOf(link.jti) }),
          action: `${oauthBasePath(this.scope)}/oauth/connect`,
          title: `Connect ${connectedName(link)}`,
          subtitle: `For ${link.account}`,
          error,
        }),
      );

    // The browser's sign-in cookie names a user of another issuer with that issuer, as their credentials are kept
    const owner = credentialUserOwner(link.user);
    if (this.refusedForBrowser(owner, link.account, () => this.noteConnect(link, 'signed_in_browser_required'))) {
      return;
    }
    if (method === 'GET') {
      this.respond(render());
      return;
    }
    if (method !== 'POST') {
      this.respond(this.htmlPage(this.renderError('invalid_request', 'Method not allowed. Use GET or POST.'), 405));
      return;
    }

    const result = await connectPages.complete(
      link,
      fields[PROVIDER_CONNECT_FIELD] ?? '',
      fields[confirmationCodeInputOf(link.jti).name] ?? '',
    );
    if (!result.ok) {
      this.noteConnect(link, result.reason);
      this.respond(render(result.message));
      return;
    }
    this.noteConnect(link);
    this.logger.info(`Connected the credential of auth provider "${connectedName(link)}"`);
    this.respond(this.htmlPage(buildConnectSuccessPage({ key: connectedName(link) })));
  }

  // ============================================
  // Helpers
  // ============================================

  /** Report a provider connect page's outcome to `CREDENTIAL_CHANGES` use listeners: used, or refused and why. */
  private noteConnect(link: AuthProvidersConnectLink, refusal?: ConnectRefusalReason): void {
    let changes;
    try {
      changes = this.get(CREDENTIAL_CHANGES);
    } catch {
      return;
    }
    changes.emitUse({
      type: refusal ? 'connect-refused' : 'connect-used',
      providers: [link.provider],
      ...(link.connection !== undefined && { connection: link.connection }),
      caller: { user: link.user },
      at: Date.now(),
      ...(refusal && { reason: refusal }),
    });
  }

  /**
   * In local and remote mode, refuses a page opened in a browser that didn't sign in to this server as `owner` (or for
   * a user no browser sign-in here can name), before any attempt is taken, so the link stays usable for its user.
   */
  private refusedForBrowser(
    owner: UserStoreOwner | undefined,
    account: string | undefined,
    onRefused?: () => void,
  ): boolean {
    const localAuth = this.scope.auth as Partial<LocalPrimaryAuth>;
    const bound = localAuth.requiresSignedInBrowser === true;
    const { request } = this.rawInput;
    const serverName = this.scope.metadata?.info?.name;
    if (requestOpensConnectPage(request, bound, owner, localAuth.signingSecret ?? '', serverName)) return false;
    onRefused?.();
    const user = account ?? 'the user it was made for';
    this.respond(
      this.htmlPage(
        this.renderError(
          'signed_in_browser_required',
          `This connect link is for ${user}. Open it in a browser where you signed in to this server as ${user}. ` +
            'To sign in from this browser, sign in to this server again from your MCP client, then run the tool again.',
        ),
        403,
      ),
    );
    return true;
  }

  /** Verify the signed resume token against the server secret (constant-time + expiry), and that this server made it. */
  private verifyToken(token: string, localAuth: LocalPrimaryAuth): CredentialResumePayload | null {
    const secret = new TextDecoder().decode(localAuth.secret);
    const payload = verifyCredentialResumeToken(token, secret);
    return payload?.server === this.scope.metadata?.info?.name ? payload : null;
  }

  /** Resolve the single credential field to render from `login.fields` (first field), or a default. */
  private resolveConnectField(login: LoginConfig | undefined, key: string): { name: string; def: LoginFieldConfig } {
    const fields = login?.fields ?? {};
    const entries = Object.entries(fields);
    if (entries.length > 0) {
      const [name, def] = entries[0];
      return { name, def };
    }
    // Default: a password input named after the credential key.
    return { name: key, def: { type: 'password', label: key, required: true, placeholder: 'Enter value' } };
  }

  /** An HTML response with the built-in auth pages' security headers (#263). */
  private htmlPage(markup: string, status = 200): ReturnType<typeof httpRespond.html> {
    return httpRespond.html(markup, status, builtInAuthPageHeaders({ csp: 'inline' }));
  }

  /** Render the single-field connect page (reusing the login field renderer). */
  private renderConnectPage(
    payload: CredentialResumePayload,
    login: LoginConfig | undefined,
    token: string,
    error?: string,
  ): string {
    const { name, def } = this.resolveConnectField(login, payload.key);
    const action = `${oauthBasePath(this.scope)}/oauth/connect`;
    const [field] = toLoginExtraFields({ [name]: def });
    return buildConnectPage({
      token,
      field,
      ...(payload.confirm && { codeField: confirmationCodeInputOf(payload.jti) }),
      action,
      title: login?.title ?? `Connect ${payload.key}`,
      subtitle: payload.account !== undefined ? `For ${payload.account}` : login?.subtitle,
      logoUri: login?.logoUri,
      error,
    });
  }

  /**
   * Build the {@link AuthenticateContext} and invoke the verifier with the resume
   * context. A throwing verifier is converted into a clean failure.
   */
  private async runAuthenticate(
    authenticateFn: (
      input: { fields: Record<string, string>; resume?: { sub: string; key: string; context?: string } },
      ctx: AuthenticateContext,
    ) => Promise<AuthenticateResult>,
    fields: Record<string, string>,
    payload: CredentialResumePayload,
  ): Promise<AuthenticateResult> {
    const ctx: AuthenticateContext = {
      get: <T>(token: unknown): T => this.get(token as Parameters<typeof this.get>[0]) as T,
      fetch: (input: RequestInfo | URL, init?: RequestInit) => this.contextFetch(input, init),
      logger: this.scope.logger.child('authenticate'),
    };
    try {
      const result = await authenticateFn(
        { fields, resume: { sub: payload.sub, key: payload.key, context: payload.context } },
        ctx,
      );
      if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        return { ok: false, message: 'Could not connect the credential. Please try again.' };
      }
      return result;
    } catch (err) {
      this.logger.error(`authenticate() threw during connect: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, message: 'Could not connect the credential. Please try again.' };
    }
  }

  /** Outbound fetch handed to the verifier (routes through the auth instance when available). */
  private contextFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const auth = this.scope.auth as { fetch?: (i: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
    if (typeof auth?.fetch === 'function') {
      return auth.fetch(input, init);
    }
    return fetch(input, init);
  }

  /** Fire a `notifications/resources/updated` to callers subscribed to the credential (best-effort). */
  private notifyResourcesUpdated(key: string): void {
    try {
      this.scope.resources.notifyContentChanged(`credential://${encodeURIComponent(key)}`);
    } catch {
      // Best-effort only — never fail the connect on a notification error.
    }
  }

  /** Parse a urlencoded/JSON POST body into a flat record. */
  private coerceBody(request: ServerRequest): Record<string, unknown> {
    const body: unknown = request.body;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>;
    }
    if (typeof body === 'string' && body.length > 0) {
      const trimmed = body.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const json: unknown = JSON.parse(trimmed);
          if (json && typeof json === 'object' && !Array.isArray(json)) return json as Record<string, unknown>;
        } catch {
          // fall through to urlencoded
        }
      }
      if (trimmed.includes('=') || trimmed.includes('&')) {
        const params = new URLSearchParams(trimmed);
        const out: Record<string, string> = {};
        for (const [k, v] of params) out[k] = v;
        return out;
      }
    }
    return {};
  }

  /** Collect submitted credential field values from query + body (excluding reserved params). */
  private collectFields(request: ServerRequest, body: Record<string, unknown>): Record<string, string> {
    const fields: Record<string, string> = {};
    const absorb = (source: Record<string, unknown> | undefined) => {
      if (!source) return;
      for (const [k, v] of Object.entries(source)) {
        if (RESERVED_CONNECT_PARAMS.has(k)) continue;
        if (typeof v === 'string') fields[k] = v;
        else if (Array.isArray(v) && typeof v[0] === 'string') fields[k] = v[0];
      }
    };
    absorb(request.query as Record<string, unknown>);
    absorb(body);
    return fields;
  }

  /** Render a small error page (escaped). */
  private renderError(error: string, description: string): string {
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Connect Error</title></head>
<body style="font-family:-apple-system,sans-serif;padding:40px;text-align:center">
<h1 style="color:#e53e3e">Connect Error</h1>
<p><code>${escapeHtml(error)}</code></p>
<p>${escapeHtml(description)}</p>
</body></html>`;
  }
}

function isStorableCredential(credential: AuthenticateCredential | undefined): credential is AuthenticateCredential {
  return !!credential && typeof credential.key === 'string' && typeof credential.secret === 'string';
}

export { OauthConnectFlow };
