/**
 * Authorization Endpoint — GET /oauth/authorize
 *
 * Who calls: Browser via the Client (RP).
 *
 * When: Start of the flow.
 *
 * Purpose: Authenticate the user and obtain consent; returns an authorization code to the client's redirect URI.
 *
 * Notes: Must support PKCE. Implicit/Hybrid are out in OAuth 2.1.
 */
/**
 * Typical parameter shapes
 *
 * /oauth/authorize (GET)
 *
 * response_type=code, client_id, redirect_uri, scope, state, code_challenge, code_challenge_method=S256, (optionally request_uri from PAR)
 */
import {
  buildFederatedLoginPage,
  buildIncrementalAuthPage,
  builtInAuthPageHeaders,
  createFederatedAuthSession,
  escapeHtml,
  grantHasEnded,
  grantScopes,
  incrementalAuthRequiresSignIn,
  incrementalAuthTicketOwner,
  isLoopbackRedirectUri,
  keepAuthUiCsrf,
  openIncrementalAuthTicketProfile,
  renderLocalLoginPage,
  sealPendingLogin,
  signInCanNameTicketUser,
  startNextProvider,
  verifyIncrementalAuthTicket,
  type AppAuthCard,
  type AuthProviderDetectionResult,
  type ConsentStateRecord,
  type FederatedLoginStateRecord,
  type IncrementalAuthTicketPayload,
  type LoginConfig,
  type PendingAuthorizationRecord,
  type ProviderCard,
  type ProviderPkce,
  type RegisteredClient,
} from '@frontmcp/auth';
import { MAX_AUTHORIZE_PARAM_LENGTH } from '@frontmcp/auth/schemas';
import { internalZ as z, type ZodError } from '@frontmcp/lazy-zod';
import { generateCodeVerifier, randomUUID, sha256Base64url } from '@frontmcp/utils';

import {
  computeResource,
  enforceGlobalRateLimit,
  enforceIpFilter,
  Flow,
  FlowBase,
  HttpHtmlSchema,
  httpInputSchema,
  HttpRedirectSchema,
  httpRespond,
  HttpTextSchema,
  isLocalMode,
  isOrchestratedMode,
  isPublicMode,
  isRemoteMode,
  resourceUriMatches,
  StageHookOf,
  type FlowOutputOf,
  type FlowPlan,
  type FlowRunOptions,
  type HttpCookie,
  type ServerRequest,
} from '../../common';
import { oauthBasePath } from '../../flows/flow.http-path';
import { errorMessageForLog, requestTextForLog } from '../../logger/request-text';
import { signInIdHash } from '../../logger/session-id-hash';
import {
  authUiExtraPath,
  buildAuthUiPage,
  buildFederatedState,
  buildIncrementalState,
  buildLoginState,
  formActionSources,
  type AuthFlowState,
  type AuthUiRegistry,
} from '../auth-ui';
import { incrementalTicketAudience, initialAuthorizedApps } from '../authorized-apps.utils';
import { CimdDisabledError, CimdError, CimdService, clientMetadataDocumentSchema } from '../cimd';
import { clientDetailsOf, clientDisplayName, isListedClient } from '../client-display-name';
import { projectConsentTools } from '../consent-tools.helper';
import {
  getConfiguredProviders,
  pickerProviders,
  providerAuthorizationEndpoints,
  renderFederatedStep,
  showsProvidersStepByStep,
  startFederatedSteps,
  toAuthProvider,
} from '../federated-steps';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';
import { allowsSkippingApps, requiredProviderIds } from '../required-providers.utils';
import {
  createRequestSigninBinding,
  requestOpensConnectPage,
  signinBindingCookie,
  signinCookiePath,
  withCookie,
} from './signin-binding.utils';

/**
 * Quick checklist (security & correctness)
 * - PKCE (S256) required for public clients (and basically for all).
 * - Use authorization code grant only (no implicit/hybrid).
 * - Rotate refresh tokens and bind them to client + user + scopes.
 * - Prefer private_key_jwt or mTLS for confidential clients.
 * - PAR + JAR recommended for higher security.
 * - Consider DPoP (proof-of-possession) to reduce token replay.
 * - Keep codes very short-lived (e.g., ≤60 s) and single-use.
 * - Publish discovery and JWKS, rotate keys safely.
 * - Decide JWT vs opaque access tokens; provide introspection if opaque.
 */

// ============================================
// OAuth 2.1 Authorization Request Schemas
// ============================================

/**
 * RFC 7636 PKCE: code_challenge is base64url(sha256(code_verifier))
 * Must be 43-128 characters of A-Za-z0-9-._~
 */
const pkceChallengeSchema = z
  .string()
  .min(43, 'code_challenge must be at least 43 characters')
  .max(128, 'code_challenge must be at most 128 characters')
  .regex(/^[A-Za-z0-9_-]+$/, 'code_challenge must contain only A-Za-z0-9-_');

/**
 * OAuth 2.1 requires S256 only (plain is deprecated)
 */
const codeChallengeMethodSchema = z.literal('S256', {
  message: 'code_challenge_method must be "S256" (OAuth 2.1)',
});

/**
 * OAuth 2.1 authorization code flow only
 */
const responseTypeSchema = z.literal('code', {
  message: 'response_type must be "code" (OAuth 2.1)',
});

/**
 * Validate that a URI uses only http or https scheme.
 * Rejects dangerous schemes like javascript:, data:, vbscript:, etc.
 */
const safeRedirectUriSchema = z.url().refine(
  (uri) => {
    try {
      const url = new URL(uri);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  },
  { message: 'redirect_uri must use http or https scheme' },
);

/**
 * Validated OAuth authorization request for orchestrated mode
 */
const oauthAuthorizeRequestSchema = z.object({
  response_type: responseTypeSchema,
  client_id: z.string().min(1, 'client_id is required'),
  redirect_uri: safeRedirectUriSchema,
  code_challenge: pkceChallengeSchema,
  code_challenge_method: codeChallengeMethodSchema.optional().default('S256'),
  scope: z.string().max(MAX_AUTHORIZE_PARAM_LENGTH).optional(),
  state: z.string().max(MAX_AUTHORIZE_PARAM_LENGTH).optional(),
  resource: z.string().url().optional(),
});

/**
 * Minimal request for anonymous/default provider mode
 */
const anonymousAuthorizeRequestSchema = z.object({
  redirect_uri: safeRedirectUriSchema,
  state: z.string().optional(),
});

export type OAuthAuthorizeRequest = z.infer<typeof oauthAuthorizeRequestSchema>;
export type AnonymousAuthorizeRequest = z.infer<typeof anonymousAuthorizeRequestSchema>;

// ============================================
// Flow Schemas
// ============================================

const inputSchema = httpInputSchema;

const stateSchema = z.object({
  isDefaultAuthProvider: z
    .boolean()
    .describe('No sign-in to run: no auth options, or public mode (the same configuration, written out)'),
  isOrchestrated: z.boolean().describe('If FrontMcp is orchestrated (local oauth proxy, remote oauth proxy)'),
  allowAnonymous: z.boolean().describe('Allow anonymous access, force orchestrated mode'),
  // Validated OAuth request (after validation)
  validatedRequest: oauthAuthorizeRequestSchema.optional(),
  // Raw parameters for error handling
  rawRedirectUri: z.string().optional(),
  rawState: z.string().optional(),
  // Validation errors
  validationErrors: z.array(z.string()).optional(),
  // Pending authorization ID (for login flow)
  pendingAuthId: z.string().optional(),
  // Progressive/Incremental Authorization
  isIncrementalAuth: z.boolean().default(false).describe('Whether this is an incremental auth request'),
  targetAppId: z.string().optional().describe('Target app ID for incremental authorization'),
  targetToolId: z.string().optional().describe('Target tool ID that triggered the incremental auth'),
  existingSessionId: z.string().optional().describe('Existing session ID for incremental auth'),
  /**
   * The VERIFIED incremental-authorization ticket (GHSA-2c4g-9c8x-6m8g). Set
   * only when `?ticket=` carried a valid, unexpired server signature. Its `sub`
   * is the proven identity the expanded grant is minted for; `isIncrementalAuth`
   * is derived from its presence, never from a raw query parameter.
   */
  incrementalTicket: z.custom<IncrementalAuthTicketPayload>().optional(),
  /**
   * Apps the client already holds a grant for (the prior `authorized_apps`
   * claim), carried forward on an incremental authorize so the newly-minted
   * token is the UNION of prior apps + the target app. Only consulted when
   * incremental auth is enabled.
   */
  priorAuthorizedAppIds: z.array(z.string()).optional().describe('Prior authorized app IDs to carry forward'),
  // Federated Login (multi-provider)
  requiresFederatedLogin: z.boolean().default(false).describe('Whether this auth requires federated login UI'),
  // Consent Flow
  requiresConsent: z.boolean().default(false).describe('Whether consent flow is enabled'),
  // CIMD (Client ID Metadata Documents)
  isCimdClient: z.boolean().default(false).describe('Whether client_id is a CIMD URL'),
  cimdMetadata: clientMetadataDocumentSchema.optional().describe('CIMD metadata document for the client'),
  registeredClientAuthMethod: z
    .string()
    .optional()
    .describe('How the registered client validated here authenticates at the token endpoint'),
  clientName: z
    .string()
    .optional()
    .describe('The name the auth pages show for the client: its CIMD or registered client_name, else its client_id'),
});

const outputSchema = z.union([
  HttpRedirectSchema, // for account/login or oauth/callback
  HttpTextSchema,
  HttpHtmlSchema, // for login page
]);

const plan = {
  pre: [
    'checkIpFilter',
    'acquireQuota',
    'parseInput',
    'validateInput',
    'checkIfAuthorized', // used for direct code generation if refresh-token is provided
  ],
  execute: ['prepareAuthorizationRequest', 'buildAuthorizeOutput'],
  post: ['validateOutput'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'oauth:authorize': FlowRunOptions<
      OauthAuthorizeFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'oauth:authorize' as const;
const Stage = StageHookOf(name);

/** Provider ids declared via top-level `auth.providers` (local-mode federation). */
function getConfiguredProviderIds(auth: unknown): string[] {
  return getConfiguredProviders(auth).map((p) => p.id);
}

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
  middleware: {
    method: 'GET',
    path: '/oauth/authorize',
  },
})
export default class OauthAuthorizeFlow extends FlowBase<typeof name> {
  /**
   * The issuer identifier to advertise on an authorization response (RFC 9207).
   *
   * Returns `undefined` when the configured auth instance has no issuer, so the
   * parameter is simply omitted rather than emitted empty — a client validating
   * `iss` treats absence as "not supported" and proceeds.
   *
   * With `request`, the issuer the tokens redeemed for this request name
   * (`LocalPrimaryAuth.issuerFor`); without it, the boot-time issuer.
   */
  private resolveIssuer(request?: ServerRequest): string | undefined {
    const auth = this.scope.auth as Partial<LocalPrimaryAuth> | undefined;
    const issuer: unknown = request && auth?.issuerFor ? auth.issuerFor(request) : auth?.issuer;
    return typeof issuer === 'string' && issuer.length > 0 ? issuer : undefined;
  }
  private logger = this.scope.logger.child('OauthAuthorizeFlow');

  /** The sign-in binding cookie, once the pending authorization exists (see `prepareAuthorizationRequest`). */
  private signinCookie: HttpCookie | undefined;
  /** Its hash, kept on the pending authorization and on remote mode's federated session. */
  private signinBindingHash: string | undefined;
  /** The pending authorization, when the picker shows one provider per page (its first step is rendered). */
  private federatedStepRecord: PendingAuthorizationRecord | undefined;
  /** Whether an "authorize this app" ticket asks its user to sign in here (see `prepareAuthorizationRequest`). */
  private ticketSignsIn = false;

  /**
   * Respond, giving the browser the sign-in binding cookie once a pending
   * authorization was created: the sign-in page, the provider-selection and
   * incremental pages, a custom `auth.ui` page and remote mode's redirect to the
   * upstream provider all carry it.
   */
  override respond(output: FlowOutputOf<typeof name>): void {
    super.respond(this.signinCookie ? withCookie(output, this.signinCookie) : output);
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
    const { metadata } = this.scope;
    const { request } = this.rawInput;

    // Store raw params for error handling (redirect_uri and state needed for error responses)
    const rawRedirectUri = request.query['redirect_uri'] as string | undefined;
    const rawState = request.query['state'] as string | undefined;

    // Progressive/Incremental Authorization (GHSA-2c4g-9c8x-6m8g).
    //
    // An incremental authorize SKIPS the login step, so it is only legitimate
    // for a caller the server has already authenticated. The proof is the
    // framework-signed `?ticket=`, minted in the call-tool flow at the moment
    // an AuthorizationRequiredError is raised — the one point where the
    // caller's identity is verified. `mode`, `app`, `tool` and `apps` are raw
    // client input and NEVER decide this on their own: without a valid ticket
    // the request is an ordinary login and runs the full credential gate.
    const incrementalTicket = this.verifyIncrementalTicket(request.query['ticket']);
    const isIncrementalAuth = incrementalTicket !== undefined;
    const targetAppId = incrementalTicket?.appId;
    const targetToolId = incrementalTicket?.toolId;
    // Apps the grant should cover.
    //
    // On an INCREMENTAL authorize these are read from the signed ticket: the
    // new grant is `prior ∪ targetApp`, so letting the client name `prior`
    // would let it widen its own grant.
    //
    // On an ORDINARY login `?apps=` is still honoured — there it can only
    // NARROW (omitting it grants every app in the scope), so a client asking
    // for less is self-restriction, not escalation.
    let priorAuthorizedAppIds: string[] | undefined;
    if (incrementalTicket) {
      priorAuthorizedAppIds =
        incrementalTicket.priorAppIds && incrementalTicket.priorAppIds.length > 0
          ? Array.from(new Set(incrementalTicket.priorAppIds))
          : undefined;
    } else {
      const appsParam = request.query['apps'];
      if (appsParam) {
        const ids = (Array.isArray(appsParam) ? appsParam : [appsParam])
          .flatMap((v) => String(v).split(','))
          .map((v) => v.trim())
          .filter(Boolean);
        priorAuthorizedAppIds = ids.length > 0 ? Array.from(new Set(ids)) : undefined;
      }
    }
    // Retained for the record only; never used as an authentication signal.
    const sessionIdParam: unknown = request.query['session_id'];
    const existingSessionId = typeof sessionIdParam === 'string' ? sessionIdParam : undefined;

    // No `auth` is public mode (AuthRegistry's default): an explicit
    // `auth: { mode: 'public' }` is the same server and answers the same way.
    const isDefaultAuthProvider = !metadata.auth || isPublicMode(metadata.auth);

    // Check if orchestrated mode requires federated login. Two triggers:
    // 1. Top-level `auth.providers` declared (local-mode multi-provider
    //    orchestration — GitHub/Slack/Jira as a turnkey local default).
    // 2. Apps with their own auth providers (app-level federation).
    let requiresFederatedLogin = false;
    if (metadata.auth && isOrchestratedMode(metadata.auth)) {
      const configProviders = getConfiguredProviderIds(metadata.auth);
      // Check if scope has apps with different auth providers
      const apps = this.scope.apps.getApps();
      const appsWithAuth = apps.filter((app) => app.metadata.auth);
      requiresFederatedLogin = configProviders.length > 0 || appsWithAuth.length > 0;
    }

    // `federatedAuth.minProviders` / `requiredProviders` ask for linked providers; with none to link, refuse.
    const federatedAuth = metadata.auth && isLocalMode(metadata.auth) ? metadata.auth.federatedAuth : undefined;
    if (!requiresFederatedLogin && (federatedAuth?.minProviders || federatedAuth?.requiredProviders?.length)) {
      this.logger.error(
        'OAuth authorize: federatedAuth.minProviders or requiredProviders is set, but there is no provider to link',
      );
      this.respondWithError(
        [
          'Sign-in is not available: this server requires linked providers but none is configured. ' +
            'Add auth.providers (or an app with its own auth), or remove federatedAuth.minProviders and requiredProviders.',
        ],
        undefined,
        rawState,
        'server_error',
      );
      return;
    }

    // Check if consent flow is enabled
    let requiresConsent = false;
    if (metadata.auth && isOrchestratedMode(metadata.auth)) {
      const consentConfig = metadata.auth.consent;
      requiresConsent = consentConfig?.enabled === true;
    }

    this.state.set({
      isOrchestrated: true,
      allowAnonymous: isDefaultAuthProvider,
      isDefaultAuthProvider,
      rawRedirectUri,
      rawState,
      // Progressive/Incremental Authorization
      isIncrementalAuth,
      targetAppId,
      targetToolId,
      existingSessionId,
      priorAuthorizedAppIds,
      incrementalTicket,
      // Federated Login
      requiresFederatedLogin,
      // Consent Flow
      requiresConsent,
    });

    if (isIncrementalAuth) {
      this.logger.info(
        `Incremental authorization requested for app: ${requestTextForLog(targetAppId)}, tool: ${requestTextForLog(targetToolId)}`,
      );
    }

    if (requiresFederatedLogin) {
      this.logger.info(`Federated login required: Multiple auth providers detected`);
    }

    if (requiresConsent) {
      this.logger.info(`Consent flow enabled: User will select tools to expose`);
    }
  }

  @Stage('validateInput')
  async validateInput() {
    const { isDefaultAuthProvider, rawRedirectUri, rawState } = this.state;
    const { request } = this.rawInput;

    // Handle default anonymous provider - minimal validation
    if (isDefaultAuthProvider) {
      const result = anonymousAuthorizeRequestSchema.safeParse({
        redirect_uri: rawRedirectUri,
        state: rawState,
      });

      if (!result.success) {
        const errors = this.formatZodErrors(result.error);
        this.logger.warn(`Anonymous authorization request validation failed: ${errorMessageForLog(errors.join(', '))}`);
        this.respond(this.htmlPage(this.renderErrorPage('invalid_request', errors.join('; ')), 400));
        return;
      }

      // SECURITY: there is no client registry to check this redirect_uri
      // against, so only a loopback redirect (a native / CLI client on the
      // user's own machine) is followed. Anything else would make this endpoint
      // an open redirect.
      if (!isLoopbackRedirectUri(result.data.redirect_uri)) {
        this.logger.warn('Anonymous authorization request with a non-loopback redirect_uri refused');
        this.respond(
          this.htmlPage(
            this.renderErrorPage(
              'invalid_request',
              'This server has no authorization configured; only a loopback redirect_uri is accepted',
            ),
            400,
          ),
        );
        return;
      }

      // Redirect with anonymous code
      const url = new URL(result.data.redirect_uri);
      url.searchParams.set('code', 'anonymous');
      if (result.data.state) {
        url.searchParams.set('state', result.data.state);
      }
      // RFC 9207 issuer identification (MCP 2026-07-28, SEP-2468): name ourselves
      // on the authorization response so the client can detect an AS mix-up before
      // it redeems the code.
      const issuer = this.resolveIssuer(this.rawInput.request);
      if (issuer) url.searchParams.set('iss', issuer);
      this.respond(httpRespond.redirect(url.toString()));
      return;
    }

    // A mode that signs no one in (static: a pre-shared token) has no
    // authorization to grant, and no client whose redirect_uri could be
    // checked: an error page, never a redirect.
    const authConfig = this.scope.metadata.auth;
    if (!authConfig || !isOrchestratedMode(authConfig)) {
      const mode = authConfig?.mode ?? 'public';
      this.logger.warn(`Authorization request refused: auth mode ${mode} does not sign users in`);
      this.respond(
        this.htmlPage(
          this.renderErrorPage(
            'unsupported_response_type',
            `This server does not sign users in (auth mode: ${mode}). Present its access token instead.`,
          ),
          400,
        ),
      );
      return;
    }

    // Orchestrated mode - full OAuth 2.1 validation
    const result = oauthAuthorizeRequestSchema.safeParse({
      response_type: request.query['response_type'],
      client_id: request.query['client_id'],
      redirect_uri: rawRedirectUri,
      code_challenge: request.query['code_challenge'],
      code_challenge_method: request.query['code_challenge_method'] ?? 'S256',
      scope: request.query['scope'],
      state: rawState,
      resource: request.query['resource'],
    });

    if (!result.success) {
      const errors = this.formatZodErrors(result.error);
      this.logger.warn(`Authorization request validation failed: ${errorMessageForLog(errors.join(', '))}`);
      // SECURITY: the request failed schema validation, so `redirect_uri` has
      // NOT been validated against any client — do NOT 302 the OAuth error to it
      // (that is an open redirect with `state` reflection). Show an error page.
      this.respondWithError(errors, undefined, rawState);
      return;
    }

    // Grant only the scopes this server allows (RFC 6749 §3.3): a client must
    // not be able to award itself a scope such as `admin` by asking for it.
    // Every later step (login page, pending record, remote federation, the
    // minted token) reads the narrowed set.
    const authOptions = this.scope.auth?.options as
      { requireRegisteredClients?: boolean; allowedScopes?: string[] } | undefined;
    const requestedScopes = result.data.scope ? result.data.scope.split(' ').filter(Boolean) : [];
    const grantedScopes = grantScopes(requestedScopes, authOptions?.allowedScopes);
    if (grantedScopes.length < requestedScopes.length) {
      this.logger.info(
        `OAuth authorize: not granting scope(s) outside allowedScopes: ${requestTextForLog(
          requestedScopes.filter((s) => !grantedScopes.includes(s)).join(' '),
        )}`,
      );
    }
    let validatedRequest: OAuthAuthorizeRequest = {
      ...result.data,
      scope: grantedScopes.length > 0 ? grantedScopes.join(' ') : undefined,
    };

    // Store validated request
    this.state.set('validatedRequest', validatedRequest);

    // SECURITY (open redirect): an OAuth error may be sent to `redirect_uri`
    // only once the server has validated that redirect_uri for this client —
    // a registered client's own redirect_uris, a CIMD document, or the
    // operator's `dcr.allowedRedirectUris`. Until then every error is an error
    // PAGE, whatever order the checks below fail in.
    const { client_id, redirect_uri } = validatedRequest;
    const cimdService = this.get(CimdService);
    const registry = (this.scope.auth as Partial<LocalPrimaryAuth> | undefined)?.dcrClientRegistry;
    const redirectAllowlisted = !!registry?.hasRedirectAllowlist() && registry.isRedirectUriAllowed(redirect_uri);
    let redirectVerified = redirectAllowlisted;
    let declaredClientScope: string | undefined;

    // Local-AS DCR allowlist enforcement (#462). When `auth.dcr` declares a
    // redirect_uri allowlist, a redirect_uri outside it is refused BEFORE a
    // pending authorization is created, for every client (CIMD included, as
    // defense in depth), with an error page: that redirect_uri is not one
    // this server may send anything to. No-op when no allowlist is configured.
    const isCimdClientId = !!cimdService?.enabled && cimdService.isCimdClientId(client_id);
    const redirectError = this.checkDcrRedirectAllowlist(redirect_uri);
    if (redirectError) {
      this.logger.warn(`OAuth authorize: DCR allowlist rejection — ${errorMessageForLog(redirectError)}`);
      this.respondWithError([redirectError], undefined, rawState);
      return;
    }

    // A client registered before a restart or on another instance is read from the token storage (#1478). The
    // registration load returns is the one checked below: a load for another client can drop it from memory meanwhile.
    let loaded: RegisteredClient | undefined;
    if (!isCimdClientId) loaded = registry?.load ? await registry.load(client_id) : registry?.get?.(client_id);

    // A CIMD client id on a server with CIMD off has no metadata document to validate it, and no
    // registration either: refuse it (CimdDisabledError) rather than treat the URL as a plain id.
    if (cimdService && !cimdService.enabled && cimdService.isCimdClientId(client_id) && !loaded) {
      const disabled = new CimdDisabledError();
      this.logger.warn(`OAuth authorize: CIMD client_id refused, CIMD is disabled: ${requestTextForLog(client_id)}`);
      this.respondWithError([disabled.message], undefined, rawState);
      return;
    }

    if (isCimdClientId) {
      try {
        this.logger.debug(`Processing CIMD client_id: ${requestTextForLog(client_id)}`);
        const resolution = await cimdService.resolveClientMetadata(client_id);

        if (resolution.isCimdClient && resolution.metadata) {
          // Validate redirect_uri against CIMD document
          cimdService.validateRedirectUri(redirect_uri, resolution.metadata);
          redirectVerified = true;
          cimdService.assertSupportedClient(resolution.metadata);
          declaredClientScope = resolution.metadata.scope;

          // Store CIMD metadata for later use (e.g., consent page client_name)
          this.state.set('isCimdClient', true);
          this.state.set('cimdMetadata', resolution.metadata);

          this.logger.info(
            `CIMD client validated: ${requestTextForLog(resolution.metadata.client_name)} (${requestTextForLog(client_id)})`,
            resolution.fromCache ? ' [from cache]' : '',
          );
        }
      } catch (error) {
        // CIMD validation failed - respond with error
        // Per OAuth 2.1 spec, do NOT redirect to unvalidated redirect_uri - show error page instead
        // This prevents open-redirect attacks when CIMD validation fails
        const detail = error instanceof Error ? error.message : String(error);
        this.logger.warn(`CIMD validation failed for ${requestTextForLog(client_id)}: ${errorMessageForLog(detail)}`);
        const publicMessage = error instanceof CimdError ? error.getPublicMessage() : 'CIMD validation failed';
        this.respondWithError([publicMessage], undefined, rawState);
        return;
      }
    }

    // When the client_id is REGISTERED, `redirect_uri` MUST EXACTLY match one of
    // the client's registered redirect_uris (OAuth 2.1). This closes auth-code
    // interception: previously the token flow bound the code only to whatever
    // redirect was used at authorize time — never to the legitimate client — so
    // an attacker could lure a victim to an authorize URL carrying the victim's
    // (registered) client_id + the attacker's OWN redirect_uri and receive the
    // victim's code. Reject with an error PAGE (never redirect an unvalidated
    // redirect_uri — open-redirect guard).
    const registered = loaded;
    if (registered) {
      if (!registered.redirect_uris.includes(redirect_uri)) {
        this.logger.warn(
          `OAuth authorize: redirect_uri "${requestTextForLog(redirect_uri)}" not registered for client "${requestTextForLog(client_id)}"`,
        );
        this.respondWithError(['redirect_uri is not registered for this client'], undefined, rawState);
        return;
      }
      redirectVerified = true;
      declaredClientScope = registered.scope;
      this.state.set('registeredClientAuthMethod', registered.token_endpoint_auth_method);
    }

    // The name the pages show for the client (#1505), from the document or registration validated above: a later
    // registry lookup misses a registration another request dropped from memory meanwhile.
    this.state.set(
      'clientName',
      clientDisplayName(client_id, this.state.cimdMetadata?.client_name, registered?.client_name),
    );

    // `dcr.allowedClientIds` (#462): a client the operator didn't list may not
    // start a sign-in. Checked once `redirect_uri` is validated for the client,
    // so a registered client learns why at its own redirect_uri
    // (`unauthorized_client`, RFC 6749 §4.1.2.1); an error page when nothing
    // validated the redirect_uri. CIMD client ids are validated by the CIMD
    // layer and exempt.
    const clientIdError = isCimdClientId ? undefined : this.checkDcrClientIdAllowlist(client_id);
    if (clientIdError) {
      this.logger.warn(`OAuth authorize: DCR allowlist rejection — ${errorMessageForLog(clientIdError)}`);
      this.respondWithError(
        [clientIdError],
        redirectVerified ? redirect_uri : undefined,
        rawState,
        'unauthorized_client',
      );
      return;
    }

    if (!isCimdClientId && !registered && authOptions?.requireRegisteredClients !== false) {
      // SECURITY: an UNREGISTERED, non-CIMD client id has no trusted
      // `redirect_uris` to validate against, so accepting its attacker-chosen
      // redirect_uri lets a real authorization code be delivered to an
      // attacker. Refused unless the operator explicitly opted out with
      // `requireRegisteredClients: false` (the default is true). A
      // `dcr.allowedRedirectUris` match does NOT register a client. Show an
      // error PAGE — never redirect an unvalidated redirect_uri.
      this.logger.warn(
        `OAuth authorize: rejecting unregistered client_id "${requestTextForLog(client_id)}" (requireRegisteredClients)`,
      );
      this.respondWithError(
        ['Unknown client_id: register the client (DCR / pre-registered) or use a CIMD client-id URL'],
        undefined,
        rawState,
      );
      return;
    }

    // A client that declared its scope (RFC 7591) is granted only scopes in it
    if (declaredClientScope !== undefined) {
      const clientScopes = declaredClientScope.split(' ');
      const clientGrantedScopes = grantedScopes.filter((scope) => clientScopes.includes(scope));
      validatedRequest = {
        ...validatedRequest,
        scope: clientGrantedScopes.length > 0 ? clientGrantedScopes.join(' ') : undefined,
      };
      this.state.set('validatedRequest', validatedRequest);
    }

    // Validate resource parameter against server's canonical URI (RFC 8707).
    // Checked only after the client, so its error is redirected only to a
    // redirect_uri validated above (#260).
    const canonicalResource = computeResource(request, this.scope.entryPath, this.scope.routeBase);
    if (!validatedRequest.resource) {
      // Every token FrontMCP issues names the resource it is for (#269), so a
      // request without `resource` is a grant for this server's resource.
      this.state.set('validatedRequest', { ...validatedRequest, resource: canonicalResource });
    } else if (!resourceUriMatches(validatedRequest.resource, canonicalResource)) {
      this.logger.warn(
        `OAuth authorize: resource mismatch. Provided: ${requestTextForLog(validatedRequest.resource)}, canonical: ${canonicalResource}`,
      );
      this.respondWithError(
        ['Invalid resource parameter: does not match server resource URI'],
        redirectVerified ? redirect_uri : undefined,
        rawState,
      );
      return;
    }
  }

  /**
   * Verify a client-supplied incremental-authorization ticket.
   *
   * Returns the verified payload, or `undefined` when the parameter is absent,
   * malformed, expired, not signed by this server, does not name this server
   * and endpoint as its audience, names an app this endpoint does not authorize
   * incrementally (incremental authorization off, or not one of its apps), or
   * names its user in a way the code exchange would refuse (see `acceptsGrantSubject`). Verification is
   * side-effect free — the ticket is CLAIMED (single use) later, in
   * {@link prepareAuthorizationRequest}, so a request that fails OAuth
   * validation does not burn the user's ticket.
   */
  private verifyIncrementalTicket(raw: unknown): IncrementalAuthTicketPayload | undefined {
    const token = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : undefined;
    if (typeof token !== 'string' || token.length === 0) return undefined;

    const localAuth = this.scope.auth as LocalPrimaryAuth | undefined;
    const secret = localAuth?.signingSecret;
    if (!secret) return undefined;

    const payload = verifyIncrementalAuthTicket(token, secret);
    if (!payload) {
      this.logger.warn('Incremental auth ticket failed verification — treating as an ordinary login');
      return undefined;
    }
    if (payload.aud !== incrementalTicketAudience(this.scope)) {
      this.logger.warn(
        'Incremental auth ticket does not name this server and endpoint — treating as an ordinary login',
      );
      return undefined;
    }
    const grant = initialAuthorizedApps(this.scope.auth?.options, this.scope.apps.getApps(), [payload.appId]);
    if (!grant?.includes(payload.appId)) {
      this.logger.warn(
        'Incremental auth ticket names an app this endpoint does not authorize incrementally — treating as an ordinary login',
      );
      return undefined;
    }
    if (!localAuth.acceptsGrantSubject(payload)) {
      this.logger.warn('Incremental auth ticket does not name who named its user — treating as an ordinary login');
      return undefined;
    }
    return payload;
  }

  @Stage('checkIfAuthorized')
  async checkIfAuthorized() {
    // Intentionally empty. FrontMCP does not keep a browser login session, so
    // there is no server-side "already authorized" signal to short-circuit on
    // here. The one case that legitimately skips login — expanding an existing
    // grant — is proven by the signed incremental ticket verified in
    // `parseInput`, not by anything readable from this request.
  }

  @Stage('prepareAuthorizationRequest')
  async prepareAuthorizationRequest() {
    const {
      validatedRequest,
      isIncrementalAuth,
      targetAppId,
      targetToolId,
      existingSessionId,
      priorAuthorizedAppIds,
      requiresFederatedLogin,
      requiresConsent,
      incrementalTicket,
    } = this.state;
    const { metadata } = this.scope;

    if (!validatedRequest) {
      // Should not reach here if validation passed
      return;
    }

    // Store pending authorization request
    const auth = this.scope.auth;
    if (!auth || !('authorizationStore' in auth)) {
      this.respond(this.htmlPage(this.renderErrorPage('server_error', 'Authorization not configured'), 500));
      return;
    }
    const localAuth = auth as LocalPrimaryAuth;
    const store = localAuth.authorizationStore;

    // Only the client whose session got the ticket presents it
    if (incrementalTicket?.clientId !== undefined && incrementalTicket.clientId !== validatedRequest.client_id) {
      this.logger.warn('Incremental auth ticket presented by another client than the one it was made for; refused');
      this.respond(
        this.htmlPage(
          this.renderErrorPage(
            'access_denied',
            'This link was made for another app. Run the tool again from the app that asked for it.',
          ),
          400,
        ),
      );
      return;
    }

    // With `requireSignIn` (the default) a ticket asks for a sign-in, unless this browser signed its user in here. It
    // always asks for one once the grant it expands has ended, and in remote mode, where the provider signs the user in
    const grantEnded = incrementalTicket?.grantTimes !== undefined && grantHasEnded(incrementalTicket.grantTimes);
    const signsInAtProvider = metadata.auth !== undefined && isRemoteMode(metadata.auth);
    const signsIn =
      grantEnded ||
      signsInAtProvider ||
      (incrementalAuthRequiresSignIn(this.scope.auth?.options) &&
        !(
          incrementalTicket &&
          localAuth.signingSecret &&
          requestOpensConnectPage(
            this.rawInput.request,
            true,
            incrementalAuthTicketOwner(incrementalTicket),
            localAuth.signingSecret,
            this.scope.metadata?.info?.name,
          )
        ));
    this.ticketSignsIn = signsIn;
    // Local mode's sign-in page names only its own users, not one a provider named
    if (signsIn && incrementalTicket && !signInCanNameTicketUser(metadata.auth, incrementalTicket)) {
      this.logger.warn('Incremental auth ticket names a user the sign-in page cannot sign in; refused');
      this.respond(
        this.htmlPage(
          this.renderErrorPage(
            'access_denied',
            'This link adds an app for an account this sign-in cannot sign in. Sign in again from your client.',
          ),
          400,
        ),
      );
      return;
    }

    // Claim the incremental ticket — exactly once, and only now that the OAuth
    // request itself has validated, so a rejected request does not burn it. A
    // replayed or unclaimable ticket downgrades to an ordinary login rather
    // than failing the request outright.
    let effectiveIncremental = isIncrementalAuth;
    // Everything the ticket supplied, so a downgrade drops all of it together.
    let effectivePriorAppIds = priorAuthorizedAppIds;
    if (incrementalTicket) {
      const claimed = await localAuth.claimIncrementalTicket(
        incrementalTicket.jti,
        Math.max(0, incrementalTicket.exp - Date.now()),
      );
      if (!claimed) {
        this.logger.warn('Incremental auth ticket already used — falling back to an ordinary login');
        effectiveIncremental = false;
        // The prior grant list came from the ticket too. Keeping it would
        // narrow an ordinary login to exactly the apps the caller already had,
        // while the target app is gone — so the tool call that triggered this
        // is still unauthorized and starts the same flow over again.
        effectivePriorAppIds = undefined;
        this.state.set({
          isIncrementalAuth: false,
          targetAppId: undefined,
          targetToolId: undefined,
          priorAuthorizedAppIds: undefined,
        });
      }
    }

    // Build federated login state if multiple providers
    let federatedLogin: FederatedLoginStateRecord | undefined;
    if (requiresFederatedLogin) {
      // Build provider IDs from apps with auth
      const apps = this.scope.apps.getApps();
      const providerIds: string[] = [];

      // Add top-level configured providers (local-mode multi-provider
      // orchestration — these have real registered provider configs).
      for (const id of getConfiguredProviderIds(metadata.auth)) {
        if (!providerIds.includes(id)) {
          providerIds.push(id);
        }
      }

      // Add parent provider only when there are no top-level configured
      // providers (the legacy app-level federation path).
      if (providerIds.length === 0 && metadata.auth && isOrchestratedMode(metadata.auth)) {
        providerIds.push('__parent__');
      }

      // Add app-level providers
      for (const app of apps) {
        if (app.metadata.auth) {
          const appId = app.metadata.id || app.metadata.name;
          if (!providerIds.includes(appId)) {
            providerIds.push(appId);
          }
        }
      }

      federatedLogin = {
        providerIds,
        selectedProviderIds: undefined,
        skippedProviderIds: undefined,
      };
    }

    // Build consent state if enabled
    let consent: ConsentStateRecord | undefined;
    if (requiresConsent) {
      // Derive the offerable tool ids from the scope via the SHARED projection
      // (effective runtime ids, `excludedTools` removed) so the authorize-time
      // available set, the consent screen, and the call-time enforcement all
      // agree on the same identifiers.
      const consentConfig = metadata.auth && isOrchestratedMode(metadata.auth) ? metadata.auth.consent : undefined;
      const { availableToolIds } = projectConsentTools(this.scope, consentConfig?.excludedTools);

      consent = {
        enabled: true,
        availableToolIds,
        selectedToolIds: undefined,
        consentCompleted: false,
      };
    }

    const pendingRecord = store.createPendingRecord({
      clientId: validatedRequest.client_id,
      redirectUri: validatedRequest.redirect_uri,
      scopes: validatedRequest.scope ? validatedRequest.scope.split(' ') : [],
      pkce: {
        challenge: validatedRequest.code_challenge,
        method: 'S256',
      },
      state: validatedRequest.state,
      resource: validatedRequest.resource,
      // Progressive/Incremental Authorization Fields. `isIncremental` reflects a
      // CLAIMED, server-signed ticket; `incrementalSub` is the identity that
      // ticket proved, and is the only subject the callback may mint for when
      // it skips the credential gate.
      isIncremental: effectiveIncremental,
      incrementalSub: effectiveIncremental ? incrementalTicket?.sub : undefined,
      incrementalSubjectIssuer: effectiveIncremental ? incrementalTicket?.subjectIssuer : undefined,
      incrementalSubjectOrigin: effectiveIncremental ? incrementalTicket?.subjectOrigin : undefined,
      incrementalWithoutSignIn: effectiveIncremental && !signsIn,
      incrementalGrantTimes: effectiveIncremental && !signsIn ? incrementalTicket?.grantTimes : undefined,
      targetAppId: effectiveIncremental ? targetAppId : undefined,
      targetToolId: effectiveIncremental ? targetToolId : undefined,
      existingSessionId,
      existingGrant:
        effectiveIncremental && incrementalTicket?.authorizationId
          ? { authorizationId: incrementalTicket.authorizationId, owner: incrementalAuthTicketOwner(incrementalTicket) }
          : undefined,
      priorAuthorizedAppIds: effectivePriorAppIds,
      // Federated Login State
      federatedLogin,
      // Consent State
      consent,
      clientAuthMethod: this.clientAuthMethodOf(validatedRequest.client_id, localAuth),
      // The pages after this one (a sign-in shown again, consent) show the same name.
      clientName: this.clientNameOf(validatedRequest.client_id),
    });

    // The token the grant expansion mints keeps the email and name of the subject the ticket proved.
    const ticketProfile =
      effectiveIncremental && !signsIn && incrementalTicket && localAuth.signingSecret
        ? openIncrementalAuthTicketProfile(incrementalTicket, localAuth.signingSecret)
        : undefined;
    if (ticketProfile) {
      pendingRecord.verifiedLogin = sealPendingLogin(localAuth.secret, pendingRecord.id, ticketProfile);
    }

    // The picker asks one provider per page: the sign-in starts on the first step.
    if (
      federatedLogin &&
      !effectiveIncremental &&
      metadata.auth &&
      !isRemoteMode(metadata.auth) &&
      showsProvidersStepByStep(this.scope.auth?.options)
    ) {
      startFederatedSteps(pendingRecord, this.scope);
      this.federatedStepRecord = pendingRecord;
    }

    // Tie the sign-in to this browser (RFC 9700 §4.7): the callbacks that
    // resume it require the cookie every response from here on sets.
    const binding = createRequestSigninBinding(this.rawInput.request, pendingRecord.id);
    pendingRecord.signinBinding = binding.hash;
    this.signinBindingHash = binding.hash;
    this.signinCookie = signinBindingCookie(
      this.rawInput.request,
      binding,
      signinCookiePath(localAuth.issuer, this.scope.fullPath),
    );

    await localAuth.authorizationStore.storePendingAuthorization(pendingRecord);
    this.logger.info(
      `Pending authorization created: ${signInIdHash(pendingRecord.id)}${
        effectiveIncremental ? ` (incremental for app: ${requestTextForLog(targetAppId)})` : ''
      }${requiresFederatedLogin ? ' (federated)' : ''}${requiresConsent ? ' (consent enabled)' : ''}`,
    );

    this.state.set('pendingAuthId', pendingRecord.id);
  }

  @Stage('buildAuthorizeOutput')
  async buildAuthorizeOutput() {
    const {
      pendingAuthId,
      validatedRequest,
      isIncrementalAuth,
      targetAppId,
      targetToolId,
      requiresFederatedLogin,
      isCimdClient,
      cimdMetadata,
    } = this.state;

    if (!validatedRequest || !pendingAuthId) {
      return;
    }

    // Remote mode (`mode: 'remote'`): a single MANDATORY upstream provider.
    // Skip BOTH the in-tree login page and the provider-selection page — start
    // the federated session for that one provider and redirect straight to the
    // upstream IdP. An "authorize this app" ticket gets the same sign-in.
    const { metadata } = this.scope;
    if (metadata.auth && isRemoteMode(metadata.auth)) {
      await this.startRemoteFederation(pendingAuthId, validatedRequest);
      return;
    }

    // The CIMD or registered client_name, else the client_id (#1505).
    const clientName = this.clientNameOf(validatedRequest.client_id);

    // For a ticket that asks for no sign-in, render a single-app authorization page
    if (isIncrementalAuth && targetAppId && !this.ticketSignsIn) {
      const apps = this.scope.apps.getApps();
      const app = apps.find((a) => a.metadata.id === targetAppId);
      const appName = app?.metadata?.name || targetAppId;
      const appDescription = app?.metadata?.description;

      // Custom `@AuthUi({ slot: 'incremental' })` renderer takes over when registered.
      const customIncremental = await this.tryRenderCustomSlot(
        'incremental',
        pendingAuthId,
        (common) =>
          buildIncrementalState(common, {
            appId: targetAppId,
            appName,
            appDescription,
            toolId: targetToolId,
            redirectUri: validatedRequest.redirect_uri,
          }),
        [validatedRequest.redirect_uri],
      );
      if (customIncremental) return;

      const incrementalAuthHtml = this.renderIncrementalAuthPage({
        pendingAuthId,
        appId: targetAppId,
        appName,
        appDescription,
        toolId: targetToolId,
        redirectUri: validatedRequest.redirect_uri,
      });

      this.respond(this.htmlPage(incrementalAuthHtml));
      return;
    }

    // For federated login (multiple providers), render provider selection page; a ticket's sign-in is the login page
    if (requiresFederatedLogin && !isIncrementalAuth) {
      if (this.federatedStepRecord) {
        this.respond(renderFederatedStep(this.scope, this.federatedStepRecord, { clientName }));
        return;
      }

      // The top-level configured providers (local-mode multi-provider orchestration), else the
      // parent provider on the legacy app-level federation path, then the app-level providers.
      const providers = pickerProviders(this.scope);
      const hasConfiguredProviders = getConfiguredProviders(metadata.auth).length > 0;

      const detection: AuthProviderDetectionResult = {
        providers: new Map(providers.map((p) => [p.id, p])),
        requiresOrchestration: true,
        parentProviderId: hasConfiguredProviders ? undefined : '__parent__',
        childProviderIds: providers.filter((p) => !p.isParentProvider).map((p) => p.id),
        uniqueProviderCount: providers.length,
        validationErrors: [],
        warnings: [],
      };

      // Custom `@AuthUi({ slot: 'federated' })` renderer takes over when registered.
      const customFederated = await this.tryRenderCustomSlot(
        'federated',
        pendingAuthId,
        (common) =>
          buildFederatedState(common, {
            clientId: validatedRequest.client_id,
            clientName,
            redirectUri: validatedRequest.redirect_uri,
            providers: [...detection.providers.values()].map(toAuthProvider),
          }),
        // The selection is answered with a redirect to the first chosen provider.
        [validatedRequest.redirect_uri, ...providerAuthorizationEndpoints(this.scope, detection.providers.keys())],
      );
      if (customFederated) return;

      const federatedLoginHtml = this.renderFederatedLoginPage({
        pendingAuthId,
        detection,
        clientId: validatedRequest.client_id,
        clientName,
        redirectUri: validatedRequest.redirect_uri,
      });

      this.respond(this.htmlPage(federatedLoginHtml));
      return;
    }

    // Custom `@AuthUi({ slot: 'login' })` renderer takes over when registered.
    const customLogin = await this.tryRenderCustomSlot(
      'login',
      pendingAuthId,
      (common) =>
        buildLoginState(common, {
          clientId: validatedRequest.client_id,
          clientName,
          scopes: validatedRequest.scope ? validatedRequest.scope.split(' ').filter(Boolean) : [],
          redirectUri: validatedRequest.redirect_uri,
          logoUri: cimdMetadata?.logo_uri,
        }),
      [validatedRequest.redirect_uri],
    );
    if (customLogin) return;

    // Render a simple login page for full authorization
    // In production, this would redirect to a proper login UI
    const loginHtml = this.renderLoginPage({
      pendingAuthId,
      clientId: validatedRequest.client_id,
      clientName,
      scope: validatedRequest.scope ?? '',
      redirectUri: validatedRequest.redirect_uri,
      logoUri: cimdMetadata?.logo_uri, // Use CIMD logo_uri if available
    });

    // A `login.render` page is the app's own markup: no CSP is imposed on it,
    // the other security headers still apply.
    const auth = this.scope.metadata.auth;
    const customRender = !!(auth && auth.mode === 'local' && (auth as { login?: LoginConfig }).login?.render);
    this.respond(httpRespond.html(loginHtml, 200, builtInAuthPageHeaders({ csp: customRender ? false : 'inline' })));
  }

  /**
   * Render a custom `@AuthUi` slot when one is registered for this scope.
   *
   * Mints the per-pending-auth CSRF token (server-owned), builds the
   * {@link AuthFlowState} via `buildState` and the page of the registered
   * component, persists the token onto the pending authorization record (so the
   * callback can verify it across nodes), and responds with the page + CSP /
   * anti-clickjacking headers. The token is persisted last: the callback asks
   * for a persisted one, and a built-in page carries none. `formTargets` are
   * where the callback may redirect a submission of the page (the validated
   * `redirect_uri`, upstream authorization endpoints): the page's CSP
   * `form-action` allows their origins. Returns `true` when it handled the slot
   * (caller should `return`), `false` to fall through to the built-in page (no
   * renderer / the component doesn't build).
   */
  private async tryRenderCustomSlot(
    slot: 'login' | 'consent' | 'incremental' | 'federated' | 'error',
    pendingAuthId: string,
    buildState: (common: {
      pendingAuthId: string;
      submitUrl: string;
      extraUrl: string;
      csrfToken: string;
      addedItems?: Record<string, unknown[]>;
    }) => AuthFlowState,
    formTargets: readonly string[],
  ): Promise<boolean> {
    const authUi: AuthUiRegistry | undefined = this.scope.authUi;
    if (!authUi || !authUi.hasSlot(slot)) return false;

    const { authorizationStore } = this.scope.auth as LocalPrimaryAuth;
    const record = await authorizationStore.getPendingAuthorization(pendingAuthId);
    const csrfToken = record?.authUiCsrf ?? authUi.mintCsrf(pendingAuthId);

    const state = buildState({
      pendingAuthId,
      submitUrl: `${oauthBasePath(this.scope)}/oauth/callback`,
      extraUrl: authUiExtraPath(this.scope.fullPath),
      csrfToken,
      addedItems: authUi.getAddedItems(pendingAuthId),
    });

    const page = buildAuthUiPage({ registry: authUi, slot, state, fullPath: this.scope.fullPath, formTargets });
    if (!page) return false; // the component doesn't build → fall back to the built-in page

    // Persist the CSRF token on the pending record so the callback can verify it
    // even if the in-memory registry map is on a different node.
    if (record) await keepAuthUiCsrf(authorizationStore, record, csrfToken);
    this.respond(httpRespond.html(page.html, 200, page.headers));
    return true;
  }

  /**
   * Remote mode (`mode: 'remote'`) auto-federation.
   *
   * Builds a federated auth session for the SINGLE mandatory upstream provider
   * registered by {@link LocalPrimaryAuth.registerRemoteProvider}, starts it
   * (fresh PKCE + state), persists the session, and redirects straight to the
   * upstream IdP's authorization endpoint. This reuses the exact federated
   * machinery the multi-provider local path uses (`/oauth/provider/:id/callback`
   * then completes the exchange, stores upstream tokens, and mints the FrontMCP
   * session token whose identity comes from the upstream user) — but skips the
   * in-tree login page and the provider-selection page entirely.
   *
   * No identity is collected in-tree: the federated session is created with an
   * EMPTY `userInfo` so the minted token's `sub`/`email`/`name` derive solely
   * from the upstream provider (see the provider-callback flow).
   */
  /** How the client validated here authenticates at the token endpoint: its CIMD document's or registration's method. */
  private clientAuthMethodOf(clientId: string, localAuth: LocalPrimaryAuth): string {
    return (
      this.state.cimdMetadata?.token_endpoint_auth_method ??
      this.state.registeredClientAuthMethod ??
      localAuth.dcrClientRegistry.get(clientId)?.token_endpoint_auth_method ??
      'none'
    );
  }

  /** The name the pages show for the client validated here (#1505): its CIMD or registered `client_name`, else its id. */
  private clientNameOf(clientId: string): string {
    return this.state.clientName ?? clientDisplayName(clientId, this.state.cimdMetadata?.client_name);
  }

  private async startRemoteFederation(pendingAuthId: string, validatedRequest: OAuthAuthorizeRequest): Promise<void> {
    const auth = this.scope.auth;
    if (!auth || !('federatedSessionStore' in auth)) {
      this.respond(this.htmlPage(this.renderErrorPage('server_error', 'Authorization not configured'), 500));
      return;
    }
    const localAuth = auth as LocalPrimaryAuth;
    const providerId = localAuth.remoteProviderId;

    // No upstream provider registered (no clientId and no providerConfig.dcrEnabled).
    if (!providerId || !localAuth.getProviderConfig(providerId)) {
      this.logger.error('Remote mode: no upstream provider configured for federation');
      // Drop the pending authorization stored just before this call so it does
      // not linger until TTL expiry after we abort the flow.
      await localAuth.authorizationStore.deletePendingAuthorization(pendingAuthId);
      this.respond(
        this.htmlPage(this.renderErrorPage('server_error', 'Upstream identity provider is not configured'), 500),
      );
      return;
    }

    // Build a federated session for the single provider. Identity is left empty
    // on purpose — it is filled from the upstream IdP in the provider callback.
    const { isIncrementalAuth, incrementalTicket, targetAppId, priorAuthorizedAppIds } = this.state;
    const ticket = isIncrementalAuth && targetAppId ? incrementalTicket : undefined;
    const session = createFederatedAuthSession({
      pendingAuthId,
      clientId: validatedRequest.client_id,
      redirectUri: validatedRequest.redirect_uri,
      scopes: validatedRequest.scope ? validatedRequest.scope.split(' ').filter(Boolean) : [],
      state: validatedRequest.state,
      resource: validatedRequest.resource,
      userInfo: {},
      frontmcpPkce: { challenge: validatedRequest.code_challenge, method: 'S256' },
      providerIds: [providerId],
      signinBinding: this.signinBindingHash,
      clientAuthMethod: this.clientAuthMethodOf(validatedRequest.client_id, localAuth),
      clientName: this.clientNameOf(validatedRequest.client_id),
      authorizedAppIds: initialAuthorizedApps(
        this.scope.auth?.options,
        this.scope.apps.getApps(),
        ticket ? [...(priorAuthorizedAppIds ?? []), ticket.appId] : priorAuthorizedAppIds,
      ),
      ...(ticket && { incrementalSubject: { sub: ticket.sub, subjectIssuer: ticket.subjectIssuer } }),
    });

    // Fresh PKCE + state for the upstream authorization-code exchange.
    const verifier = generateCodeVerifier();
    const challenge = sha256Base64url(verifier);
    const pkce: ProviderPkce = { verifier, challenge, method: 'S256' };
    const providerState = `federated:${session.id}:${randomUUID()}`;
    startNextProvider(session, pkce, providerState);

    await localAuth.federatedSessionStore.store(session);

    const redirectUrl = await localAuth.buildProviderAuthorizeUrl(providerId, {
      state: providerState,
      codeChallenge: pkce.challenge,
      codeChallengeMethod: 'S256',
    });

    if (!redirectUrl) {
      this.logger.error(`Remote mode: failed to build authorize URL for provider: ${providerId}`);
      // The federated session was created above; tear it down AND drop the
      // pending authorization so neither lingers until TTL expiry.
      await localAuth.federatedSessionStore.delete(session.id);
      await localAuth.authorizationStore.deletePendingAuthorization(pendingAuthId);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('server_error', `Failed to initiate authentication with provider: ${providerId}`),
          500,
        ),
      );
      return;
    }

    this.logger.info(`Remote mode: redirecting to upstream provider: ${providerId}`);
    this.respond(httpRespond.redirect(redirectUrl));
  }

  @Stage('validateOutput')
  async validateOutput() {
    // Output validation is handled by schema
  }

  /** An HTML response with the built-in auth pages' security headers (#263). */
  private htmlPage(markup: string, status = 200): ReturnType<typeof httpRespond.html> {
    return httpRespond.html(markup, status, builtInAuthPageHeaders({ csp: 'inline' }));
  }

  /**
   * Enforce the local-AS DCR `allowedRedirectUris` (#462) at authorize time,
   * for ALL clients (CIMD or not) as an open-redirect / lateral-movement guard.
   * Returns a human-readable rejection reason, or `undefined` when the
   * redirect_uri is allowed (including when no allowlist is configured, or the
   * auth instance does not expose a DCR registry — e.g. non-local modes).
   */
  private checkDcrRedirectAllowlist(redirectUri: string): string | undefined {
    const registry = (this.scope.auth as Partial<LocalPrimaryAuth> | undefined)?.dcrClientRegistry;
    if (registry?.hasRedirectAllowlist() && !registry.isRedirectUriAllowed(redirectUri)) {
      return `redirect_uri "${redirectUri}" is not in the configured allowlist`;
    }
    return undefined;
  }

  /**
   * Enforce the local-AS DCR `allowedClientIds` (#462) at authorize time, for
   * non-CIMD client ids (the caller skips CIMD URLs, which the CIMD layer
   * validates). Returns a human-readable rejection reason, or `undefined` when
   * the client is allowed or no allowlist is configured.
   */
  private checkDcrClientIdAllowlist(clientId: string): string | undefined {
    const registry = (this.scope.auth as Partial<LocalPrimaryAuth> | undefined)?.dcrClientRegistry;
    if (registry?.hasClientIdAllowlist() && !registry.isClientIdAllowed(clientId)) {
      return `client_id "${clientId}" is not in the configured allowlist`;
    }
    return undefined;
  }

  /**
   * Format Zod errors into human-readable strings
   */
  private formatZodErrors(error: ZodError): string[] {
    return error.issues.map((err) => {
      const path = err.path.length > 0 ? `${err.path.join('.')}: ` : '';
      return `${path}${err.message}`;
    });
  }

  /**
   * Respond with OAuth error - redirect if possible, otherwise show error page.
   *
   * @param redirectUri A redirect_uri validated for the client; omit it for an error page.
   * @param error       The RFC 6749 §4.1.2.1 error code. Default `invalid_request`.
   */
  private respondWithError(errors: string[], redirectUri?: string, state?: string, error = 'invalid_request'): void {
    const errorDescription = errors.join('; ');

    // Try to redirect with error if we have a valid and safe redirect_uri
    // Must validate against safeRedirectUriSchema to prevent open-redirect/XSS on error paths
    if (redirectUri) {
      const safe = safeRedirectUriSchema.safeParse(redirectUri);
      if (safe.success) {
        const url = new URL(safe.data);
        url.searchParams.set('error', error);
        url.searchParams.set('error_description', errorDescription);
        if (state) {
          url.searchParams.set('state', state);
        }
        // RFC 9207 §2: an error response names the issuer too, so a client can tell which
        // authorization server refused before it acts on the error.
        const issuer = this.resolveIssuer(this.rawInput.request);
        if (issuer) url.searchParams.set('iss', issuer);
        this.respond(httpRespond.redirect(url.toString()));
        return;
      }
      // Unsafe redirect_uri (javascript:, data:, etc.), fall through to error page
    }

    this.respond(this.htmlPage(this.renderErrorPage(error, errorDescription), 400));
  }

  /**
   * Render the local login page.
   *
   * Honors `auth.login` (Checkpoint 3a): a `login.render` override yields full
   * custom HTML, `login.fields` extends the built-in form, and otherwise the
   * unchanged default email/name page is rendered. Rendering is delegated to
   * the shared `renderLocalLoginPage` helper so the authorize flow and the
   * callback error re-render stay in sync.
   */
  private renderLoginPage(params: {
    pendingAuthId: string;
    clientId: string;
    clientName?: string;
    scope: string;
    redirectUri: string;
    logoUri?: string;
  }): string {
    const { pendingAuthId, clientId, clientName, scope, redirectUri, logoUri } = params;
    const callbackPath = `${oauthBasePath(this.scope)}/oauth/callback`;

    // Read the optional login customization from the local auth options.
    // Only local mode carries `login`; any other mode leaves it undefined,
    // preserving the default page exactly.
    const auth = this.scope.metadata.auth;
    const login: LoginConfig | undefined =
      auth && auth.mode === 'local' ? (auth as { login?: LoginConfig }).login : undefined;

    const ctx = {
      clientId,
      clientName: clientName ?? clientId,
      logoUri,
      scopes: scope ? scope.split(' ').filter(Boolean) : [],
      pendingAuthId,
      callbackPath,
      redirectUri,
      clientListed: isListedClient(this.scope, clientId),
      formTargets: formActionSources([redirectUri]),
      fields: login?.fields ?? {},
    };

    return renderLocalLoginPage(login, ctx);
  }

  /**
   * Render incremental authorization page for a single app using HTMX templates
   */
  private renderIncrementalAuthPage(params: {
    pendingAuthId: string;
    appId: string;
    appName: string;
    appDescription?: string;
    toolId?: string;
    redirectUri: string;
  }): string {
    const { pendingAuthId, appId, appName, appDescription, toolId } = params;
    const callbackPath = `${oauthBasePath(this.scope)}/oauth/callback`;

    const app: AppAuthCard = {
      appId,
      appName,
      description: appDescription,
    };

    return buildIncrementalAuthPage({
      app,
      toolId: toolId || 'unknown tool',
      sessionHint: pendingAuthId,
      callbackPath,
    });
  }

  /**
   * Render federated login page for multiple auth providers using HTMX templates
   */
  private renderFederatedLoginPage(params: {
    pendingAuthId: string;
    detection: AuthProviderDetectionResult;
    clientId: string;
    clientName: string;
    redirectUri: string;
  }): string {
    const { pendingAuthId, detection, clientId, clientName, redirectUri } = params;
    const callbackPath = `${oauthBasePath(this.scope)}/oauth/callback`;
    const authOptions = this.scope.auth?.options;
    const required = requiredProviderIds(authOptions, this.scope.apps.getApps());

    // Convert detection providers to ProviderCard format
    const providers: ProviderCard[] = [...detection.providers.values()].map((provider) => ({
      providerId: provider.id,
      providerName: provider.id,
      providerUrl: provider.providerUrl,
      mode: provider.mode,
      appIds: provider.appIds.filter((id) => id !== '__parent__'),
      isPrimary: provider.isParentProvider,
      required: required.includes(provider.id),
    }));

    return buildFederatedLoginPage({
      providers,
      clientName,
      client: clientDetailsOf(this.scope, { clientId, redirectUri }),
      pendingAuthId,
      callbackPath,
      allowSkip: allowsSkippingApps(authOptions),
    });
  }

  /**
   * Render an error page
   */
  private renderErrorPage(error: string, description: string): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Authorization Error</title>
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
  </style>
</head>
<body>
  <div class="error-container">
    <div class="error-icon">⚠️</div>
    <h1>Authorization Error</h1>
    <p><span class="error-code">${escapeHtml(error)}</span></p>
    <p>${escapeHtml(description)}</p>
  </div>
</body>
</html>`;
  }
}

export { OauthAuthorizeFlow };
