/**
 * OAuth Provider Callback Endpoint — GET /oauth/provider/:providerId/callback
 *
 * Who calls: Browser after user completes OAuth with an upstream provider
 *
 * When: During multi-provider (federated) authentication flow
 *
 * Purpose: Exchange upstream provider's authorization code for tokens,
 *          store tokens securely, then redirect to next provider or complete auth
 *
 * Flow:
 * 1. User selects providers on federated login page
 * 2. System redirects to first provider's /authorize
 * 3. User completes auth with provider
 * 4. Provider redirects here with authorization code
 * 5. We exchange code for tokens, store them
 * 6. If more providers in queue, redirect to next
 * 7. If all providers done, issue FrontMCP JWT
 */

import {
  authTimeOf,
  buildClientApprovalPage,
  buildToolConsentPage,
  builtInAuthPageHeaders,
  completeCurrentProvider,
  consentDestinationOf,
  consentRecordUser,
  escapeHtml,
  getNextProvider,
  isOwnResource,
  isSameSubject,
  isSessionComplete,
  isUnverifiedEmail,
  normalizeIssuer,
  rememberedConsentUser,
  startNextProvider,
  subjectFromProvider,
  type ConsentConfig,
  type FederatedAuthSession,
  type ProviderPkce,
  type ProviderTokens,
  type ProviderUserInfo,
  type RememberedConsentRecord,
  type SubjectOrigin,
  type UserStoreOwner,
} from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import {
  base64urlEncode,
  generateCodeVerifier,
  randomBytes,
  randomUUID,
  sha256,
  sha256Base64url,
  timingSafeEqual,
} from '@frontmcp/utils';

import {
  computeResource,
  enforceGlobalRateLimit,
  enforceIpFilter,
  Flow,
  FlowBase,
  FlowControl,
  HttpHtmlSchema,
  httpInputSchema,
  HttpRedirectSchema,
  httpRespond,
  isOrchestratedMode,
  isRemoteMode,
  StageHookOf,
  type FlowPlan,
  type FlowRunOptions,
  type ScopeEntry,
} from '../../common';
import { InternalMcpError } from '../../errors';
import { oauthBasePath } from '../../flows/flow.http-path';
import { errorMessageForLog, requestTextForLog } from '../../logger/request-text';
import { signInIdHash } from '../../logger/session-id-hash';
import { initialAuthorizedApps, withoutSkippedApps } from '../authorized-apps.utils';
import { clientDetailsOf, isListedClient, resolveClientDisplayName } from '../client-display-name';
import { projectConsentTools } from '../consent-tools.helper';
import {
  LocalPrimaryAuth,
  validateAuthorizationIssuer,
  type ConsentMetadata,
  type UserInfo,
} from '../instances/instance.local-primary-auth';
import { requiredProviderIds } from '../required-providers.utils';
import { parseFormBody } from './form-body.utils';
import {
  browserSigninCookie,
  clearedSigninBindingCookie,
  expandedAuthorizationId,
  INCREMENTAL_OTHER_USER,
  requestHoldsSigninBinding,
  SIGNED_IN_ELSEWHERE,
  signedInOwnerOf,
  signedInTenantOf,
  SIGNIN_BINDING_REFUSED,
  signinCookiePath,
  withCookie,
} from './signin-binding.utils';

const inputSchema = httpInputSchema;

const stateSchema = z.object({
  // From URL params
  providerId: z.string().optional(),
  // From query params
  code: z.string().optional(),
  error: z.string().optional(),
  errorDescription: z.string().optional(),
  providerState: z.string().optional(),
  /** RFC 9207 `iss` from the authorization response, when the AS sent one. */
  responseIssuer: z.string().optional(),
  // Federated session
  federatedSessionId: z.string().optional(),
  federatedSession: z.unknown().optional(), // FederatedAuthSession
  // Provider tokens
  providerTokens: z.unknown().optional(), // ProviderTokens
  providerIssuer: z.string().optional(),
  providerUserInfo: z.unknown().optional(), // ProviderUserInfo
  // Consent round-trip (the consent screen POSTs back here after all providers
  // are linked): the federated session id, the screen's CSRF token and the
  // submitted tool selection.
  consentSessionId: z.string().optional(),
  consentCsrf: z.string().optional(),
  consentSubmitted: z.boolean().default(false),
  selectedTools: z.array(z.string()).optional(),
  // The Deny button of the client approval page.
  clientDenied: z.boolean().default(false),
});

const outputSchema = z.union([HttpRedirectSchema, HttpHtmlSchema]);

const plan = {
  pre: [
    'checkIpFilter',
    'acquireQuota',
    'parseInput',
    'handleConsentSubmission',
    'loadFederatedSession',
    'validateProviderCallback',
  ],
  execute: ['exchangeProviderCode', 'storeProviderTokens', 'handleNextProviderOrComplete'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'oauth:provider-callback': FlowRunOptions<
      OauthProviderCallbackFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

/** Claims of an OpenID sign-in that describe the sign-in itself, not the user: never worth forwarding. */
const PROTOCOL_CLAIMS = new Set([
  'sub',
  'email',
  'email_verified',
  'name',
  'iss',
  'aud',
  'exp',
  'iat',
  'nbf',
  'jti',
  'auth_time',
  'nonce',
  'acr',
  'amr',
  'azp',
  'at_hash',
  'c_hash',
  'sid',
]);

/** The query parameters of an authorization response this flow reads. */
const CALLBACK_PARAMETERS = ['code', 'error', 'error_description', 'state', 'iss'] as const;

let droppedProviderClaimsNoted = false;

/**
 * Say once per process, at debug level, that remote mode left out claims the provider sent, and how to add them.
 * Leaving them out is the default: `providerConfig.forwardClaims` stays opt-in, so identity-provider data stays out
 * of FrontMCP's tokens unless listed.
 */
function noteDroppedProviderClaims(logger: { debug(message: string): void }, claims: Record<string, unknown>): void {
  if (droppedProviderClaimsNoted) return;
  const dropped = Object.keys(claims).filter((claim) => !PROTOCOL_CLAIMS.has(claim));
  if (dropped.length === 0) return;
  droppedProviderClaimsNoted = true;
  logger.debug(
    `Remote mode: the provider sent claims FrontMCP's token leaves out (${dropped.join(', ')}); only sub, email ` +
      'and name are added. List the ones to add in providerConfig.forwardClaims.',
  );
}

const name = 'oauth:provider-callback' as const;
const Stage = StageHookOf(name);

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
  middleware: {
    // No `method`: the provider redirects here with a GET, and the federated
    // consent screen POSTs its selection back here.
    path: '/oauth/provider/:providerId/callback',
  },
})
export default class OauthProviderCallbackFlow extends FlowBase<typeof name> {
  private logger = this.scope.logger.child('OauthProviderCallbackFlow');

  /**
   * Get LocalPrimaryAuth instance with type safety
   * @throws Error if auth is not LocalPrimaryAuth
   */
  private getLocalAuth(): LocalPrimaryAuth {
    const auth = this.scope.auth;
    if (!(auth instanceof LocalPrimaryAuth)) {
      throw new InternalMcpError('OauthProviderCallbackFlow requires LocalPrimaryAuth', 'AUTH_CONFIG_ERROR');
    }
    return auth;
  }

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

    // Extract provider ID from URL params
    const providerId = request.params?.['providerId'] as string | undefined;

    // RFC 6749, section 3.1: no parameter is sent more than once. A query parser makes a list of a repeated one, and may
    // make an object of `state[a]=b`
    const query: Record<string, unknown> = request.query;
    const structured = CALLBACK_PARAMETERS.find((name) => query[name] !== undefined && typeof query[name] !== 'string');
    if (structured) {
      this.logger.warn(`Provider callback whose '${structured}' parameter is not a single value; refused`);
      const description = `The parameter '${structured}' is not a single value.`;
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', description), 400));
      return;
    }

    // Extract OAuth callback params from query
    const code = request.query['code'] as string | undefined;
    const error = request.query['error'] as string | undefined;
    const errorDescription = request.query['error_description'] as string | undefined;
    const providerState = request.query['state'] as string | undefined;
    // RFC 9207: the authorization server SHOULD name itself here so the client
    // can detect a mix-up before redeeming the code.
    const responseIssuer = request.query['iss'] as string | undefined;

    // Consent round-trip params (set when the consent screen POSTs back here
    // after all providers are linked). `consent_session` identifies the still
    // alive federated session, `csrf` is the screen's token and `tools` the
    // submitted selection. They are read from a POSTed form body only: a
    // consent that arrives in a URL (a link, an image, a redirect) is refused.
    if (request.query['consent_session'] !== undefined) {
      this.logger.warn('Federated consent submitted in the query string; refused');
      this.respond(
        this.htmlPage(this.renderErrorPage('invalid_request', 'Consent must be submitted from the consent page.'), 400),
      );
      return;
    }
    const body = String(request.method).toUpperCase() === 'POST' ? parseFormBody(request.body) : {};
    const firstString = (value: unknown): string | undefined =>
      typeof value === 'string' ? value : Array.isArray(value) && typeof value[0] === 'string' ? value[0] : undefined;
    const consentSessionId = firstString(body['consent_session']);
    const consentCsrf = firstString(body['csrf']);
    const consentSubmitted = firstString(body['consent_submitted']) === '1';
    const clientDenied = firstString(body['action']) === 'deny';
    const toolsParam = body['tools'];
    const selectedTools =
      typeof toolsParam === 'string'
        ? [toolsParam]
        : Array.isArray(toolsParam)
          ? toolsParam.filter((t): t is string => typeof t === 'string')
          : undefined;

    this.state.set({
      providerId,
      code,
      error,
      errorDescription,
      providerState,
      responseIssuer,
      consentSessionId,
      consentCsrf,
      consentSubmitted,
      selectedTools,
      clientDenied,
    });

    if (providerId) {
      this.logger.info(`Provider callback received for: ${requestTextForLog(providerId)}`);
    }
  }

  /**
   * Handle a consent-screen submission for a federated login.
   *
   * Federated logins complete (mint the code) here, AFTER all providers are
   * linked. When consent mode is enabled, {@link completeFederatedAuth} first
   * renders the consent screen, which POSTs back to this endpoint with
   * `consent_session=<sessionId>`, the screen's `csrf` token and `tools=`. This
   * stage loads that still alive session, checks the token, applies the
   * selection (validating + `requireSelection`), and completes the mint —
   * short-circuiting the provider-code path entirely.
   */
  @Stage('handleConsentSubmission')
  async handleConsentSubmission() {
    const { consentSessionId, consentCsrf, consentSubmitted, selectedTools, clientDenied } = this.state;
    if (!consentSessionId) {
      return; // Not a consent round-trip — fall through to the provider-callback path.
    }

    const localAuth = this.getLocalAuth();
    const sessionStore = localAuth.federatedSessionStore;
    if (!sessionStore) {
      this.respond(this.htmlPage(this.renderErrorPage('server_error', 'Federated authentication not configured'), 500));
      return;
    }

    const session = await sessionStore.get(consentSessionId);
    if (!session) {
      this.respond(
        this.htmlPage(
          this.renderErrorPage('invalid_request', 'Authentication session expired. Please try again.'),
          400,
        ),
      );
      return;
    }

    if (!this.fromBrowserThatStarted(session)) return;

    // The session id is no secret (it travels in every upstream `state`), so a
    // submission counts only with the token of the consent screen this server
    // showed for the session. No token on the session means no screen was shown.
    if (!session.consentCsrf || !consentCsrf || !timingSafeEqualStr(session.consentCsrf, consentCsrf)) {
      this.logger.warn('Federated consent CSRF token mismatch');
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', 'Invalid or missing CSRF token'), 400));
      return;
    }

    // A consent round-trip may only COMPLETE federation once every provider has
    // been linked. A crafted `consent_session` pointing at a session with
    // providers still queued/in-flight must NOT short-circuit to completion —
    // otherwise a token could be minted before the upstream exchanges finish.
    if (!isSessionComplete(session)) {
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', 'Authentication is still in progress.'), 400));
      return;
    }

    if (clientDenied) {
      this.logger.info('The user denied the client on the approval page');
      if (!(await this.abandon(session))) {
        this.respondSessionEnded();
        return;
      }
      this.respondToClient(session, {
        error: 'access_denied',
        error_description: 'The user did not approve the client',
      });
      return;
    }

    await this.completeFederatedAuth(session, { consentSubmitted, selectedTools });
  }

  @Stage('loadFederatedSession')
  async loadFederatedSession() {
    const { providerState } = this.state;

    if (!providerState) {
      this.logger.warn('Missing state parameter in provider callback');
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', 'Missing state parameter'), 400));
      return;
    }

    // Extract federated session ID from state
    // State format: "federated:{sessionId}:{randomNonce}"
    const stateParts = providerState.split(':');
    if (stateParts.length < 3 || stateParts[0] !== 'federated') {
      this.logger.warn('Provider callback with a state of an unknown format; refused');
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', 'Invalid state parameter'), 400));
      return;
    }

    const federatedSessionId = stateParts[1];
    this.state.set('federatedSessionId', federatedSessionId);

    // Load federated session from store
    const localAuth = this.getLocalAuth();
    const sessionStore = localAuth.federatedSessionStore;

    if (!sessionStore) {
      this.logger.error('Federated session store not configured');
      this.respond(this.htmlPage(this.renderErrorPage('server_error', 'Federated authentication not configured'), 500));
      return;
    }

    const session = await sessionStore.get(federatedSessionId);

    if (!session) {
      this.logger.warn(`Federated session not found or expired: ${signInIdHash(federatedSessionId)}`);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('invalid_request', 'Authentication session expired. Please try again.'),
          400,
        ),
      );
      return;
    }

    // SECURITY: the upstream `state` nonce is the ONLY cryptographic binding
    // between this provider callback and the local federated session, so it
    // MUST be verified in EVERY mode. Previously `stateValidation: 'format'`
    // skipped this equality check (only the `federated:` prefix/arity was
    // validated above), which let an attacker who completes their OWN upstream
    // login replay their valid provider `code` with
    // `state = federated:<victimSessionId>:<nonce>` and inject their provider
    // account/tokens into the victim's federated session. The nonce check is
    // now unconditional; `stateValidation` can no longer relax it.
    const expectedState = session.currentProviderState;
    if (!expectedState || expectedState !== providerState) {
      if (this.getStateValidation() === 'format') {
        this.logger.warn(
          'federatedAuth.stateValidation:"format" no longer skips provider-state nonce verification (security hardening) — the callback state must match the value issued for this session',
        );
      }
      this.logger.warn('State mismatch for provider callback');
      this.respond(
        this.htmlPage(
          this.renderErrorPage('invalid_request', 'Invalid state parameter. Please restart authentication.'),
          400,
        ),
      );
      return;
    }

    // RFC 9700 §4.7: the provider must return the browser that started this
    // sign-in. The `state` is no proof of that: whoever started the sign-in has
    // it, and could send someone else's browser to the provider with it, which
    // would come back with a code for that person's provider account. The
    // binding cookie `/oauth/authorize` gave the starting browser is.
    if (!this.fromBrowserThatStarted(session)) return;

    this.state.set('federatedSession', session);
  }

  /**
   * Whether this request comes from the browser that started the sign-in of
   * `session` (it carries the session's binding cookie). Responds with a 400
   * page, and returns false, when it doesn't.
   */
  private fromBrowserThatStarted(session: FederatedAuthSession): boolean {
    const ownResource = computeResource(this.rawInput.request, this.scope.entryPath, this.scope.routeBase);
    if (!isOwnResource(session.resource, ownResource)) {
      this.logger.warn("Provider callback for a sign-in started at another app's authorize endpoint; refused");
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', SIGNED_IN_ELSEWHERE), 400));
      return false;
    }
    if (requestHoldsSigninBinding(this.rawInput.request, session.pendingAuthId, session.signinBinding)) return true;
    this.logger.warn('Provider callback without the sign-in binding cookie of its federated session; refused');
    this.respond(this.htmlPage(this.renderErrorPage('invalid_request', SIGNIN_BINDING_REFUSED), 400));
    return false;
  }

  @Stage('validateProviderCallback')
  async validateProviderCallback() {
    const { providerId, code, error, errorDescription, federatedSession } = this.state;
    const session = federatedSession as FederatedAuthSession | undefined;

    if (!session) {
      return; // Already handled in loadFederatedSession
    }

    // Check for OAuth error from provider
    if (error) {
      this.logger.warn(
        `Provider ${requestTextForLog(providerId)} returned error: ${requestTextForLog(error)} - ${requestTextForLog(errorDescription)}`,
      );

      // A declined sign-in may SKIP an optional provider of a local-mode
      // federated login (the user signed in on the login page). Remote mode's
      // provider is the sign-in itself (#259): a decline there, like any other
      // provider error, ends the attempt without a code.
      const localAuth = this.getLocalAuth();
      const mandatory = localAuth.remoteProviderId !== undefined && localAuth.remoteProviderId === providerId;
      if (error === 'access_denied' && !mandatory) {
        this.logger.info(`User declined authorization for provider: ${requestTextForLog(providerId)}`);
        // Fall through to complete current provider as skipped
      } else {
        await this.abandon(session);
        this.respond(
          this.htmlPage(
            error === 'access_denied'
              ? this.renderErrorPage('access_denied', 'Sign-in was declined at the identity provider.')
              : this.renderErrorPage('provider_error', `Authentication provider error: ${errorDescription || error}`),
            400,
          ),
        );
        return;
      }
    }

    // Verify provider ID matches current provider in session
    if (session.currentProviderId !== providerId) {
      this.logger.warn(
        `Provider ID mismatch: expected ${session.currentProviderId}, got ${requestTextForLog(providerId)}`,
      );
      this.respond(
        this.htmlPage(
          this.renderErrorPage('invalid_request', 'Provider ID mismatch. Please restart authentication.'),
          400,
        ),
      );
      return;
    }

    // Verify we have a code (unless error was access_denied)
    if (!code && error !== 'access_denied') {
      this.logger.warn('Missing authorization code in provider callback');
      this.respond(
        this.htmlPage(this.renderErrorPage('invalid_request', 'Missing authorization code from provider'), 400),
      );
      return;
    }

    // RFC 9207 issuer identification (MCP 2026-07-28, SEP-2468).
    //
    // When the authorization server names itself on the authorization response,
    // that name MUST match the issuer we recorded for this provider BEFORE the
    // code is redeemed — otherwise a mix-up attack can hand us a code minted by
    // a different, attacker-controlled AS and we would redeem it against the
    // real one.
    if (code) {
      const providerConfig = this.getLocalAuth().getProviderConfig(providerId as string);
      const expectedIssuer = providerConfig?.verifyIssuer === false ? undefined : providerConfig?.issuer;
      const check = validateAuthorizationIssuer(
        this.state.responseIssuer,
        expectedIssuer,
        providerConfig?.additionalIssuers,
      );
      if (!check.ok) {
        this.logger.error(`Provider ${requestTextForLog(providerId)} callback rejected: ${check.reason}`);
        this.respond(
          this.htmlPage(
            this.renderErrorPage('invalid_request', 'Authorization response came from an unexpected issuer.'),
            400,
          ),
        );
        return;
      }
    }
  }

  @Stage('exchangeProviderCode')
  async exchangeProviderCode() {
    const { providerId, code, error, federatedSession } = this.state;
    const session = federatedSession as FederatedAuthSession | undefined;

    if (!session || !providerId) {
      return;
    }

    // Skip token exchange if user declined (access_denied)
    if (error === 'access_denied') {
      this.logger.info(`Skipping token exchange for declined provider: ${requestTextForLog(providerId)}`);
      // Mark as completed with no tokens
      this.state.set('providerTokens', null);
      return;
    }

    if (!code) {
      return;
    }

    const localAuth = this.getLocalAuth();

    try {
      // Exchange authorization code for tokens with upstream provider
      const providerIssuer = localAuth.providerAuthorizationServer(providerId);
      const result = await localAuth.exchangeProviderCode(providerId, code, session.currentProviderPkce?.verifier);

      if ('error' in result) {
        this.logger.error(`Provider token exchange failed: ${result.error} - ${result.error_description}`);
        this.respond(
          this.htmlPage(
            this.renderErrorPage(
              'provider_error',
              `Failed to exchange code with provider: ${result.error_description}`,
            ),
            400,
          ),
        );
        return;
      }

      const tokens: ProviderTokens = {
        accessToken: result.access_token,
        refreshToken: result.refresh_token,
        expiresAt: result.expires_in ? Date.now() + result.expires_in * 1000 : undefined,
        tokenType: result.token_type,
        scopes: result.scope?.split(' '),
        idToken: result.id_token,
      };

      this.state.set({ providerTokens: tokens, providerIssuer });

      // Resolve the upstream identity. SECURITY: this is REQUIRED for a
      // federated login — the provider is the identity source. If no stable
      // `sub` can be determined, `getProviderUserInfo` throws; abort the flow
      // with an error page rather than continuing with a missing/placeholder
      // identity (which previously collapsed distinct users to one shared sub).
      if (result.id_token || result.access_token) {
        try {
          const userInfo = await localAuth.getProviderUserInfo(providerId, result.access_token, result.id_token);
          if (
            !session.userInfo.sub &&
            userInfo.issuer === undefined &&
            localAuth.providerNamesOtherIssuers(providerId)
          ) {
            throw new Error(
              'the provider names users through more than one issuer and no verified ID token named the issuer of this user; configure the provider so its ID token verifies (issuer, and jwks or jwksUri)',
            );
          }
          this.state.set('providerUserInfo', userInfo);
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : 'Unknown error';
          this.logger.warn(`Failed to resolve user identity from provider ${requestTextForLog(providerId)}: ${errMsg}`);
          this.respond(
            this.htmlPage(
              this.renderErrorPage('access_denied', 'Could not determine your identity from the provider'),
              400,
            ),
          );
          return;
        }
      }

      this.logger.info(`Successfully exchanged code for tokens with provider: ${requestTextForLog(providerId)}`);
    } catch (err) {
      // A `respond()` inside the try (e.g. the identity-failure error page
      // above) throws FlowControl — that is control flow, not an error, so let
      // it propagate instead of masking it with a generic 500.
      if (err instanceof FlowControl) throw err;
      const errMsg = err instanceof Error ? err.message : 'Unknown error';
      this.logger.error(`Provider token exchange error: ${errMsg}`);
      this.respond(
        this.htmlPage(this.renderErrorPage('server_error', 'Failed to complete authentication with provider'), 500),
      );
    }
  }

  @Stage('storeProviderTokens')
  async storeProviderTokens() {
    const { providerId, federatedSession, providerTokens, providerUserInfo, providerIssuer } = this.state;
    const session = federatedSession as FederatedAuthSession | undefined;
    const tokens = providerTokens as ProviderTokens | null | undefined;
    const userInfo = providerUserInfo as ProviderUserInfo | undefined;

    if (!session || !providerId) {
      return;
    }

    const localAuth = this.getLocalAuth();
    const tokenStore = localAuth.orchestratedTokenStore;

    // Store tokens if we have them (user didn't decline)
    if (tokens && tokenStore) {
      // Use pendingAuthId as authorization ID for now (will be replaced with real auth ID after JWT issuance)
      const tempAuthId = `pending:${session.pendingAuthId}`;
      // Only a verified ID token, the one that named the person, and only when a remote app exchanges it
      const keepsIdToken = userInfo?.issuer !== undefined && keepsProviderIdTokens(this.scope, providerIssuer);

      await tokenStore.storeTokens(tempAuthId, providerId, {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        issuer: providerIssuer,
        ...(keepsIdToken && { idToken: tokens.idToken }),
      });

      this.logger.info(
        `Stored tokens for provider ${requestTextForLog(providerId)} (sign-in ${signInIdHash(session.pendingAuthId)})`,
      );
    }

    // Complete the current provider in the session
    if (tokens) {
      completeCurrentProvider(session, tokens, userInfo);

      // Propagate the upstream identity onto the session so the minted FrontMCP
      // token's `sub`/`email`/`name` derive from the IdP user. This is REQUIRED
      // for remote mode (no in-tree login form supplies an identity) and is a
      // safe enrichment for the multi-provider local path: only fill fields the
      // session does not already carry, so a login-form identity is never
      // overwritten by a later provider. No PII is logged.
      if (userInfo) {
        const profileFromSubject = subjectFromProvider(this.getLocalAuth().options);
        const namedEmail = session.userInfo.email;
        const namesSubject = !session.userInfo.sub && !!userInfo.sub;
        if (namesSubject) {
          session.userInfo.sub = userInfo.sub;
          session.userInfo.subjectIssuer = userInfo.issuer ?? providerIssuer;
          // The grant starts here; its user may have signed in at the provider before, and only the provider knows when
          const authTime = authTimeOf(userInfo.claims ?? {});
          session.grantTimes = {
            startedAt: Date.now(),
            ...(authTime !== undefined && { signedInAt: authTime * 1000 }),
          };
        }
        if (namesSubject && profileFromSubject) {
          // With `federatedAuth.subjectFrom: 'provider'` the email and name come from the account that names the user
          session.userInfo.email = userInfo.email;
          session.userInfo.name = userInfo.name;
        } else if (!profileFromSubject || !session.userInfo.sub) {
          if (!session.userInfo.email && userInfo.email) {
            session.userInfo.email = userInfo.email;
          }
          if (!session.userInfo.name && userInfo.name) {
            session.userInfo.name = userInfo.name;
          }
        }
        const { email } = session.userInfo;
        const provider = localAuth.getProviderConfig(providerId);
        if (email && email !== namedEmail && isUnverifiedEmail(userInfo.claims, provider)) {
          session.userInfo.emailVerified = false;
        }
      }
    } else {
      // Provider was skipped/declined - track it
      if (session.currentProviderId) {
        session.skippedProviders.push(session.currentProviderId);
      }
      session.currentProviderId = undefined;
      session.currentProviderPkce = undefined;
      session.currentProviderState = undefined;
    }

    // Update session in store
    const sessionStore = localAuth.federatedSessionStore;
    if (sessionStore) {
      await sessionStore.update(session);
    }

    this.state.set('federatedSession', session);
  }

  @Stage('handleNextProviderOrComplete')
  async handleNextProviderOrComplete() {
    const { federatedSession } = this.state;
    const session = federatedSession as FederatedAuthSession | undefined;

    if (!session) {
      return;
    }

    const localAuth = this.getLocalAuth();

    // Check if all providers are done
    if (isSessionComplete(session)) {
      this.logger.info('All providers authenticated, completing federated auth flow');
      return this.completeFederatedAuth(session);
    }

    // Get next provider
    const nextProviderId = getNextProvider(session);
    if (!nextProviderId) {
      // No more providers, complete the flow
      return this.completeFederatedAuth(session);
    }

    // Generate PKCE for next provider
    const verifier = generateCodeVerifier();
    const challenge = sha256Base64url(verifier);
    const pkce: ProviderPkce = {
      verifier,
      challenge,
      method: 'S256',
    };

    // Generate state for next provider
    const providerState = `federated:${session.id}:${randomUUID()}`;

    // Start next provider
    startNextProvider(session, pkce, providerState);

    // Update session
    const sessionStore = localAuth.federatedSessionStore;
    if (sessionStore) {
      await sessionStore.update(session);
    }

    // Build redirect URL for next provider
    const redirectUrl = await localAuth.buildProviderAuthorizeUrl(nextProviderId, {
      state: providerState,
      codeChallenge: pkce.challenge,
      codeChallengeMethod: 'S256',
    });

    if (!redirectUrl) {
      this.logger.error(`Failed to build authorize URL for provider: ${nextProviderId}`);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('server_error', `Failed to initiate auth with provider: ${nextProviderId}`),
          500,
        ),
      );
      return;
    }

    this.logger.info(`Redirecting to next provider: ${nextProviderId}`);
    this.respond(httpRespond.redirect(redirectUrl));
  }

  /**
   * Complete the federated auth flow and issue FrontMCP JWT.
   *
   * When consent mode is enabled this runs in two passes:
   *  1. First reach (no `consent.consentSubmitted`): render the consent screen,
   *     which POSTs back to this endpoint with `consent_session`, the CSRF token
   *     kept on the session and `tools=`. The federated session is kept ALIVE
   *     for the round-trip.
   *  2. Resubmit (`consent.consentSubmitted` true): validate the selection
   *     (honoring `requireSelection`) and mint the code with the consented set.
   *
   * With consent disabled, it mints immediately (historical behavior).
   */
  /**
   * Remote mode: the claims of the provider's sign-in that `providerConfig.forwardClaims` adds to FrontMCP's token,
   * under the names it gives them. Undefined without the option, or when the provider sent none of them; FrontMCP's
   * own claims are dropped from them when the token is signed.
   */
  private forwardedProviderClaims(session: FederatedAuthSession): Record<string, unknown> | undefined {
    const options = this.scope.auth?.options;
    if (!options || !isRemoteMode(options)) return undefined;
    const providerId = this.getLocalAuth().remoteProviderId;
    const claims = providerId ? session.completedProviders.get(providerId)?.userInfo?.claims : undefined;
    if (!claims) return undefined;
    const forward = options.providerConfig?.forwardClaims;
    if (!forward) {
      noteDroppedProviderClaims(this.logger, claims);
      return undefined;
    }
    const names: Array<[string, string]> = Array.isArray(forward)
      ? forward.map((name) => [name, name])
      : Object.entries(forward);
    const forwarded: Record<string, unknown> = {};
    for (const [from, to] of names) {
      if (claims[from] !== undefined) forwarded[to] = claims[from];
    }
    return Object.keys(forwarded).length > 0 ? forwarded : undefined;
  }

  /**
   * The claims the token adds: the forwarded provider claims, those `authenticate()` returned, and `email_verified:
   * false` for an email nobody checked.
   */
  private tokenClaimsOf(session: FederatedAuthSession): Record<string, unknown> | undefined {
    const claims = {
      ...this.forwardedProviderClaims(session),
      ...session.customClaims,
      ...(session.userInfo.emailVerified === false && { email_verified: false }),
    };
    return Object.keys(claims).length > 0 ? claims : undefined;
  }

  private async completeFederatedAuth(
    session: FederatedAuthSession,
    consent?: { consentSubmitted?: boolean; selectedTools?: string[] },
  ): Promise<void> {
    const localAuth = this.getLocalAuth();

    // Build selected provider IDs from completed providers
    const selectedProviderIds = Array.from(session.completedProviders.keys());
    const skippedProviderIds = session.skippedProviders;

    // #259 — a code is minted only for a sign-in that happened. The providers
    // actually LINKED (not the ones selected, some may have been declined)
    // must meet `federatedAuth.minProviders` (default 1) and include every
    // `requiredProviders` entry, and there must be an identity: the login page's
    // or the provider's. Never an `anon:` stand-in. Under `incrementalAuth.allowSkip:
    // false` no app provider may be declined either.
    const federatedConfig = (
      localAuth.options as { federatedAuth?: { minProviders?: number; requiredProviders?: string[] } }
    ).federatedAuth;
    const minProviders = federatedConfig?.minProviders ?? 1;
    const declinedRequired = requiredProviderIds(this.scope.auth?.options, this.scope.apps.getApps()).filter((id) =>
      session.skippedProviders.includes(id),
    );
    const missingRequired = [
      ...new Set([
        ...(federatedConfig?.requiredProviders ?? []).filter((id) => !session.completedProviders.has(id)),
        ...declinedRequired,
      ]),
    ];
    if (selectedProviderIds.length < minProviders || missingRequired.length > 0) {
      this.logger.warn(
        `Federated auth refused: ${selectedProviderIds.length} provider(s) linked (minimum ${minProviders})` +
          (missingRequired.length > 0 ? `; required provider(s) not linked: ${missingRequired.join(', ')}` : ''),
      );
      await this.abandon(session);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('access_denied', 'Sign-in did not complete: a required provider was not linked.'),
          400,
        ),
      );
      return;
    }
    if (!session.userInfo.sub && !session.userInfo.email) {
      this.logger.warn('Federated auth refused: no identity from the login page or any provider');
      await this.abandon(session);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('access_denied', 'Could not determine your identity from the provider'),
          400,
        ),
      );
      return;
    }
    const userSub = session.userInfo.sub || this.generateUserSub(session.userInfo.email ?? '');
    if (localAuth.isReservedPersonSubject?.(userSub)) {
      this.logger.warn('Sign-in refused: the subject is in a namespace reserved for agent or workload tokens');
      await this.abandon(session);
      this.respond(this.htmlPage(this.renderErrorPage('access_denied', 'This account cannot sign in here'), 400));
      return;
    }
    const subjectIssuer = this.subjectIssuerOf(session, userSub);
    const subjectOrigin = this.subjectOriginOf(session, userSub);
    // Refused before any remembered consent or approval is written, as the code exchange would refuse its grant
    if (!localAuth.acceptsGrantSubject({ subjectIssuer, subjectOrigin })) {
      this.logger.warn('Federated auth refused: the sign-in does not name the issuer of its user');
      await this.abandon(session);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('access_denied', 'Sign in again: this sign-in does not name the issuer of your account'),
          400,
        ),
      );
      return;
    }
    // An "authorize this app" link adds the app only for the user it was made for
    if (
      session.incrementalSubject &&
      !isSameSubject(session.incrementalSubject, { sub: userSub, subjectIssuer }, localAuth.ownSubjectIssuer())
    ) {
      this.logger.warn('Incremental authorization refused: another user signed in than the one the link was made for');
      await this.abandon(session);
      this.respond(this.htmlPage(this.renderErrorPage('access_denied', INCREMENTAL_OTHER_USER), 400));
      return;
    }

    // ----- Consent gate (federated) -----
    const metadataAuth = this.scope.metadata.auth;
    const consentConfig =
      metadataAuth && isOrchestratedMode(metadataAuth)
        ? (metadataAuth.consent as ConsentConfig | undefined)
        : undefined;
    const consentEnabled = consentConfig?.enabled === true;

    // Stable user for rememberConsent — the minted token's `userSub`, with the issuer that named it.
    const rememberConsent = consentConfig?.rememberConsent ?? true;
    const customClaims = this.tokenClaimsOf(session);
    const signedIn = {
      sub: userSub,
      subjectIssuer,
      subjectOrigin,
      email: session.userInfo.email,
      name: session.userInfo.name,
    };
    const consentUser = this.rememberedUserOf(session, signedIn, {
      selectedProviderIds,
      skippedProviderIds,
      federatedLoginUsed: true,
      customClaims,
    });
    const canRemember = consentEnabled && rememberConsent;

    // Remote mode shows no page before the provider: the client is approved here, or on the consent screen.
    const approvalNeeded = await this.needsClientApproval(session, consentUser, rememberConsent, consent !== undefined);

    let selectedToolIds: string[] | undefined;
    let consentToRemember: RememberedConsentRecord | undefined;
    if (consentEnabled) {
      const { availableToolIds } = projectConsentTools(this.scope, consentConfig?.excludedTools);

      // Pass 1: not yet submitted → consult the remembered selection (if any) and
      // either SKIP the screen (no new tools) or re-render PRE-FILLED with it
      // (new tool appeared); otherwise render the screen fresh (keep the session).
      if (!consent?.consentSubmitted) {
        if (canRemember) {
          const remembered = await localAuth.consentStore.get(
            consentUser,
            session.clientId,
            consentDestinationOf(session.redirectUri),
          );
          if (remembered) {
            const seen = new Set(remembered.seenToolIds);
            const hasNewTool = availableToolIds.some((id) => !seen.has(id));
            if (!hasNewTool) {
              const stillSelected = remembered.selectedToolIds.filter((id) => availableToolIds.includes(id));
              this.logger.info('rememberConsent (federated): prior selection reused — skipping consent screen');
              selectedToolIds = [...new Set([...stillSelected, ...(consentConfig?.excludedTools ?? [])])];
              // Fall through to mint with the remembered selection.
            } else {
              this.logger.info(
                'rememberConsent (federated): new tool detected — re-prompting pre-filled with prior selection',
              );
              await this.keepConsentCsrf(session);
              this.respond(
                this.htmlPage(
                  await this.renderConsentScreen(session, consentConfig, undefined, remembered.selectedToolIds),
                ),
              );
              return;
            }
          }
        }

        if (selectedToolIds === undefined) {
          this.logger.info('Federated auth: all providers linked, rendering consent screen');
          await this.keepConsentCsrf(session);
          this.respond(this.htmlPage(await this.renderConsentScreen(session, consentConfig)));
          return;
        }
      }

      // Pass 2: validate the submitted selection (skipped when a remembered
      // selection was reused above and already populated `selectedToolIds`).
      if (selectedToolIds === undefined) {
        const submitted = consent?.selectedTools ?? [];
        const invalid = submitted.filter((id) => !availableToolIds.includes(id));
        if (invalid.length > 0) {
          this.logger.warn(`Federated consent: invalid tool selection: ${errorMessageForLog(invalid.join(', '))}`);
          this.respond(
            this.htmlPage(
              this.renderErrorPage(
                'invalid_request',
                'Invalid tool selection. Please restart authorization and choose from the available tools.',
              ),
              400,
            ),
          );
          return;
        }

        const requireSelection = consentConfig?.requireSelection ?? true;
        if (requireSelection && submitted.length === 0) {
          this.logger.info('Federated consent: empty submit with requireSelection — re-rendering');
          this.respond(
            this.htmlPage(
              await this.renderConsentScreen(session, consentConfig, 'Please select at least one tool to continue.'),
            ),
          );
          return;
        }

        // Remembered once the sign-in is claimed, so a submission that loses the claim leaves no consent behind
        if (canRemember) {
          consentToRemember = {
            ...consentRecordUser(consentUser),
            clientId: session.clientId,
            destination: consentDestinationOf(session.redirectUri),
            selectedToolIds: submitted,
            seenToolIds: availableToolIds,
            updatedAt: Date.now(),
          };
        }

        // Consented set = selection ∪ always available excludedTools.
        selectedToolIds = [...new Set([...submitted, ...(consentConfig?.excludedTools ?? [])])];
      }
    }

    if (approvalNeeded) {
      this.logger.info('Federated auth: asking the user to approve the client');
      await this.keepConsentCsrf(session);
      this.respond(this.htmlPage(await this.renderClientApproval(session)));
      return;
    }

    const apps = this.scope.apps.getApps();
    const grant = session.authorizedAppIds ?? initialAuthorizedApps(this.scope.auth?.options, apps, undefined);
    const authorizedAppIds = grant && withoutSkippedApps(grant, apps, skippedProviderIds);

    const signedInOwner = signedInOwnerOf(localAuth, this.rawInput.request, signedIn, session.scopes, {
      audience: session.resource,
      consentMetadata: {
        selectedToolIds,
        selectedProviderIds,
        skippedProviderIds,
        consentEnabled: consentEnabled || undefined,
        federatedLoginUsed: true,
        authorizedAppIds,
        customClaims,
      },
    });

    // Only the first of an approval and a denial of this session acts on its provider credentials
    if (!(await localAuth.federatedSessionStore.delete(session.id))) {
      this.respondSessionEnded();
      return;
    }

    // Create authorization code with consent/federated data
    // Include pendingAuthId for token migration in token exchange flow
    const issuing = localAuth.createAuthorizationCode({
      clientId: session.clientId,
      redirectUri: session.redirectUri,
      scopes: session.scopes,
      codeChallenge: session.frontmcpPkce.challenge,
      userSub,
      subjectIssuer,
      subjectOrigin,
      userEmail: session.userInfo.email,
      userName: session.userInfo.name,
      state: session.state,
      resource: session.resource,
      // Federated login data
      selectedProviderIds,
      skippedProviderIds,
      federatedLoginUsed: true,
      // Consent data (only set when consent mode is enabled)
      consentEnabled: consentEnabled || undefined,
      selectedToolIds,
      authorizedAppIds,
      // Token migration: pendingAuthId links to tokens stored during provider callbacks
      pendingAuthId: session.pendingAuthId,
      existingAuthorizationId: expandedAuthorizationId(session.existingGrant, signedInOwner),
      clientAuthMethod: session.clientAuthMethod,
      customClaims,
      grantTimes: session.grantTimes,
    });
    // The claimed session is gone, so nothing else would discard its credentials
    const code = await issuing.catch(async (err: unknown) => {
      await this.discardSignIn(session);
      throw err;
    });
    // Only now, so a sign-in that gets no code leaves the user the credentials of the one before
    if (!(await this.startVaultSession(session, signedInOwner))) {
      await this.discardSignIn(session);
      this.respond(
        this.htmlPage(this.renderErrorPage('server_error', 'Could not start a new session. Please try again.'), 500),
      );
      return;
    }
    if (consentToRemember) await this.rememberConsentSelection(consentToRemember);
    if (consent !== undefined && rememberConsent) await this.rememberClientApproval(session, consentUser);

    this.logger.info(
      `Federated auth complete: ${selectedProviderIds.length} providers authenticated, redirecting to client`,
    );
    // An "authorize this app" grant never names its user in this browser's sign-in cookie
    this.respondToClient(session, { code }, session.incrementalSubject ? undefined : signedInOwner);
  }

  /**
   * Redirect to the client with the authorization response `params`, and remove the sign-in binding cookie. A sign-in
   * that succeeded as `signedIn` names that user in the browser's sign-in cookie.
   */
  private respondToClient(
    session: FederatedAuthSession,
    params: Record<string, string>,
    signedIn?: UserStoreOwner,
  ): void {
    const localAuth = this.getLocalAuth();
    const url = new URL(session.redirectUri);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (session.state) {
      url.searchParams.set('state', session.state);
    }
    // RFC 9207 issuer identification (MCP 2026-07-28, SEP-2468): name ourselves
    // on the authorization response so the client can detect an AS mix-up before
    // it redeems the code. The issuer discovery and the tokens name for this
    // request (#629), not the boot-time one.
    url.searchParams.set('iss', localAuth.issuerFor(this.rawInput.request));
    const request = this.rawInput.request;
    const cookiePath = signinCookiePath(localAuth.issuer, this.scope.fullPath);
    const serverName = this.scope.metadata?.info?.name;
    const redirect = withCookie(
      httpRespond.redirect(url.toString()),
      clearedSigninBindingCookie(request, session.pendingAuthId, cookiePath),
    );
    this.respond(
      signedIn !== undefined && localAuth.remembersSignedInBrowser
        ? withCookie(redirect, browserSigninCookie(request, signedIn, localAuth.signingSecret, cookiePath, serverName))
        : redirect,
    );
  }

  /**
   * Who remembered consent and approvals belong to: the subject, with its tenant (`auth.tenant`), and with its issuer
   * unless that is the server's own. An own user has the issuer of the scope's sign-in on a server with several, whose
   * apps may share the token storage.
   */
  private rememberedUserOf(
    session: FederatedAuthSession,
    user: UserInfo,
    consentMetadata: ConsentMetadata,
  ): UserStoreOwner {
    const localAuth = this.getLocalAuth();
    return rememberedConsentUser({
      sub: user.sub,
      subjectIssuer: localAuth.otherSubjectIssuer(user.subjectIssuer) ?? this.scope.signInIssuer,
      tenantId: signedInTenantOf(localAuth, this.rawInput.request, user, session.scopes, {
        audience: session.resource,
        consentMetadata,
      }),
    });
  }

  /** The issuer that named `userSub`, when a provider of this sign-in named it. */
  private subjectIssuerOf(session: FederatedAuthSession, userSub: string): string | undefined {
    return session.userInfo.sub === userSub ? session.userInfo.subjectIssuer : undefined;
  }

  /** Who named `userSub`: a provider, or this server (its login form, or a subject made from the email). */
  private subjectOriginOf(session: FederatedAuthSession, userSub: string): SubjectOrigin | undefined {
    if (session.userInfo.sub !== userSub) return 'server';
    if (session.userInfo.subjectIssuer !== undefined) return 'issuer';
    return session.userInfo.subjectOrigin;
  }

  /** Whether remote mode asks the user to approve the client; a submitted approval or consent page approves it. */
  private async needsClientApproval(
    session: FederatedAuthSession,
    user: UserStoreOwner,
    remember: boolean,
    submitted: boolean,
  ): Promise<boolean> {
    if (submitted || !this.asksClientApproval(session)) return false;
    try {
      const approvals = this.getLocalAuth().clientApprovalStore;
      return !remember || !(await approvals.get(user, session.clientId, consentDestinationOf(session.redirectUri)));
    } catch (err) {
      this.logger.warn('Client approval: the approval store failed', err);
      return true;
    }
  }

  /** Whether remote mode asks the user to approve this client: one the operator did not list. */
  private asksClientApproval(session: FederatedAuthSession): boolean {
    const metadataAuth = this.scope.metadata.auth;
    return !!metadataAuth && isRemoteMode(metadataAuth) && !isListedClient(this.scope, session.clientId);
  }

  /** Remember the approval of a claimed sign-in; a store failure is logged and does not block the code. */
  private async rememberClientApproval(session: FederatedAuthSession, user: UserStoreOwner): Promise<void> {
    if (!this.asksClientApproval(session)) return;
    try {
      await this.getLocalAuth().clientApprovalStore.set({
        ...consentRecordUser(user),
        clientId: session.clientId,
        destination: consentDestinationOf(session.redirectUri),
        selectedToolIds: [],
        seenToolIds: [],
        updatedAt: Date.now(),
      });
    } catch (err) {
      this.logger.warn('Client approval: the approval store failed', err);
    }
  }

  /** Remember the tool selection of a claimed sign-in; a store failure is logged and does not block the code. */
  private async rememberConsentSelection(record: RememberedConsentRecord): Promise<void> {
    try {
      await this.getLocalAuth().consentStore.set(record);
    } catch (err) {
      this.logger.warn('rememberConsent (federated): failed to persist selection', err);
    }
  }

  /** The page that asks the user to approve the client; it POSTs back here like the consent screen. */
  private async renderClientApproval(session: FederatedAuthSession): Promise<string> {
    return buildClientApprovalPage({
      clientName: await resolveClientDisplayName(this.scope, session),
      client: clientDetailsOf(this.scope, session),
      csrfToken: session.consentCsrf ?? '',
      callbackPath: `${oauthBasePath(this.scope)}/oauth/provider/_consent/callback`,
      userName: session.userInfo.name,
      userEmail: session.userInfo.email,
      hiddenFields: [{ name: 'consent_session', value: session.id }],
    });
  }

  /**
   * Give the federated session the consent screen's CSRF token and persist it
   * before the screen is shown. Fails closed: when the session can't be
   * written, no consent screen goes out (its submission could not be checked).
   */
  private async keepConsentCsrf(session: FederatedAuthSession): Promise<void> {
    if (session.consentCsrf) return;
    const sessionStore = this.getLocalAuth().federatedSessionStore;
    try {
      if (!sessionStore) throw new Error('no federated session store');
      session.consentCsrf = base64urlEncode(randomBytes(32));
      await sessionStore.update(session);
    } catch (err) {
      session.consentCsrf = undefined;
      this.logger.error(
        `Failed to keep the federated consent CSRF token: ${err instanceof Error ? err.message : String(err)}`,
      );
      this.respond(
        this.htmlPage(
          this.renderErrorPage('server_error', 'Failed to initialize consent securely. Please try again.'),
          500,
        ),
      );
    }
  }

  /**
   * Render the federated consent screen. The form POSTs back to this provider
   * callback endpoint with `consent_session=<sessionId>`, the session's `csrf`
   * token and the chosen `tools=` (and `consent_submitted=1`), so
   * {@link handleConsentSubmission} completes the mint. Honors the same
   * `auth.consent` flags as the non-federated path.
   */
  private async renderConsentScreen(
    session: FederatedAuthSession,
    consentConfig: ConsentConfig,
    error?: string,
    /**
     * rememberConsent prefill: pre-check these tool ids INSTEAD of
     * `consentConfig.defaultSelectedTools` so a returning user revisits their
     * prior selection on a new-tool re-prompt.
     */
    preSelectedTools?: string[],
  ): Promise<string> {
    const callbackPath = `${oauthBasePath(this.scope)}/oauth/provider/_consent/callback`;
    const { toolCards } = projectConsentTools(this.scope, consentConfig.excludedTools);

    return buildToolConsentPage({
      tools: toolCards,
      // The name the sign-in page showed (#1505).
      clientName: await resolveClientDisplayName(this.scope, session),
      client: clientDetailsOf(this.scope, session),
      // The pending_auth_id input is unused on the federated round-trip (we key
      // off `consent_session`), but the builder requires it; reuse the session id.
      pendingAuthId: session.id,
      csrfToken: session.consentCsrf ?? '',
      callbackPath,
      userName: session.userInfo.name,
      userEmail: session.userInfo.email,
      groupByApp: consentConfig.groupByApp ?? true,
      showDescriptions: consentConfig.showDescriptions ?? true,
      customMessage: consentConfig.customMessage,
      allowSelectAll: consentConfig.allowSelectAll ?? true,
      requireSelection: consentConfig.requireSelection ?? true,
      // A remembered selection (rememberConsent re-prompt) overrides the static
      // `defaultSelectedTools` pre-check.
      defaultSelectedTools: preSelectedTools ?? consentConfig.defaultSelectedTools,
      error,
      // Round-trip the session id so the resubmit re-loads the same session.
      hiddenFields: [{ name: 'consent_session', value: session.id }],
    });
  }

  /**
   * Generate a deterministic user sub from email
   */
  private generateUserSub(email: string): string {
    const hash = sha256Base64url(email.toLowerCase());
    return `user:${hash.substring(0, 16)}`;
  }

  /** Ends a sign-in that won't complete; its credentials are discarded only when this call claims its session. */
  private async abandon(session: FederatedAuthSession): Promise<boolean> {
    const localAuth = this.getLocalAuth();
    try {
      if (!(await localAuth.federatedSessionStore.delete(session.id))) return false;
    } catch (err) {
      this.logger.warn(`Failed to end an abandoned federated sign-in: ${err instanceof Error ? err.message : err}`);
      return false;
    }
    await this.discardSignIn(session);
    return true;
  }

  /**
   * Start the user's session vault with the credentials `authenticate()` returned. An "authorize this app" link goes on
   * with the session, so one that returned none leaves the vault as it is. False when the vault cannot be changed.
   */
  private async startVaultSession(session: FederatedAuthSession, owner: UserStoreOwner): Promise<boolean> {
    if (session.incrementalSubject && !session.credentials?.length) return true;
    try {
      await this.getLocalAuth().credentialVault?.startSession(owner, session.credentials);
      return true;
    } catch (err) {
      this.logger.error(`Failed to start the session vault: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Drop the pending authorization and provider tokens of a claimed sign-in that issues no code. */
  private async discardSignIn(session: FederatedAuthSession): Promise<void> {
    const localAuth = this.getLocalAuth();
    try {
      await localAuth.authorizationStore.deletePendingAuthorization(session.pendingAuthId);
    } catch (err) {
      this.logger.warn(
        `Failed to clean up an abandoned federated sign-in: ${err instanceof Error ? err.message : err}`,
      );
    }
    await localAuth.discardPendingProviderTokens(session.pendingAuthId);
  }

  /** Answer a submission for a sign-in that a concurrent approval or denial already ended. */
  private respondSessionEnded(): void {
    this.respond(
      this.htmlPage(this.renderErrorPage('invalid_request', 'Authentication session expired. Please try again.'), 400),
    );
  }

  /**
   * Render an error page
   */
  private renderErrorPage(error: string, description: string): string {
    const safeError = escapeHtml(error);
    const safeDescription = escapeHtml(description);

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Provider Authentication Error</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      background: #f5f5f5;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .error-container {
      background: white;
      padding: 40px;
      border-radius: 12px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.1);
      max-width: 500px;
      text-align: center;
    }
    .error-icon { font-size: 48px; margin-bottom: 20px; }
    h1 { color: #e53e3e; margin-bottom: 10px; }
    p { color: #666; line-height: 1.6; }
    .error-code { font-family: monospace; background: #f5f5f5; padding: 4px 8px; border-radius: 4px; }
    .retry-link {
      display: inline-block;
      margin-top: 20px;
      color: #667eea;
      text-decoration: none;
    }
    .retry-link:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="error-container">
    <div class="error-icon">⚠️</div>
    <h1>Authentication Error</h1>
    <p><span class="error-code">${safeError}</span></p>
    <p>${safeDescription}</p>
    <a href="javascript:history.back()" class="retry-link">← Go Back</a>
  </div>
</body>
</html>`;
  }

  /** An HTML response with the built-in auth pages' security headers (#263). */
  private htmlPage(markup: string, status = 200): ReturnType<typeof httpRespond.html> {
    return httpRespond.html(markup, status, builtInAuthPageHeaders({ csp: 'inline' }));
  }

  private getStateValidation(): 'strict' | 'format' {
    const authOptions = this.scope.auth?.options;
    if (authOptions && isOrchestratedMode(authOptions)) {
      return authOptions.federatedAuth?.stateValidation ?? 'strict';
    }
    return 'strict';
  }
}

/** Constant-time string compare (over SHA-256 digests, so lengths never leak) for the consent CSRF token. */
function timingSafeEqualStr(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export { OauthProviderCallbackFlow };

/** Whether a remote app of the scope exchanges the ID tokens of people who sign in through the provider `issuer`. */
function keepsProviderIdTokens(scope: Pick<ScopeEntry, 'apps' | 'auth'>, issuer: string | undefined): boolean {
  if (issuer === undefined || !scope.auth || !isOrchestratedMode(scope.auth.options)) return false;
  return scope.apps.getApps().some(({ metadata }) => {
    const remoteAuth = 'remoteAuth' in metadata ? metadata.remoteAuth : undefined;
    if (remoteAuth?.mode !== 'enterprise' || remoteAuth.subjectToken) return false;
    return normalizeIssuer(remoteAuth.idp.issuer) === normalizeIssuer(issuer);
  });
}
