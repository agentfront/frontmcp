/**
 * OAuth Callback Endpoint — GET /oauth/callback
 *
 * Who calls: Browser after user completes login form
 *
 * When: After the user submits the login form from /oauth/authorize
 *
 * Purpose: Creates an authorization code and redirects back to the client's redirect_uri
 *
 * Notes: This is a simple "demo" login callback. In production, this would integrate
 * with a real identity provider or user database.
 */

import {
  buildToolConsentPage,
  builtInAuthPageHeaders,
  checkIncrementalSignIn,
  consentDestinationOf,
  consentRecordUser,
  createFederatedAuthSession,
  escapeHtml,
  isAssertionGrantToken,
  isOwnResource,
  isQualifiedUser,
  keepAuthUiCsrf,
  openPendingLogin,
  qualifiedUser,
  rememberedConsentUser,
  renderLocalLoginPage,
  sealPendingLogin,
  startNextProvider,
  subjectFromProvider,
  subjectOfValue,
  typedProfile,
  verifiedProfile,
  type AuthenticateContext,
  type AuthenticateResult,
  type ConsentConfig,
  type ExistingGrant,
  type LoginConfig,
  type LoginRenderContext,
  type PendingAuthorizationRecord,
  type PendingLoginState,
  type ProviderPkce,
  type UserStoreOwner,
} from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { base64urlEncode, generateCodeVerifier, randomBytes, randomUUID, sha256Base64url } from '@frontmcp/utils';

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
  isRemoteMode,
  StageHookOf,
  type FlowPlan,
  type FlowRunOptions,
  type ServerRequest,
} from '../../common';
import { oauthBasePath } from '../../flows/flow.http-path';
import { errorMessageForLog, requestTextForLog } from '../../logger/request-text';
import { signInIdHash } from '../../logger/session-id-hash';
import {
  authUiExtraPath,
  buildAuthUiPage,
  buildConsentState,
  buildLoginState,
  formActionSources,
  type AuthTool,
  type AuthUiRegistry,
} from '../auth-ui';
import { initialAuthorizedApps, withoutSkippedApps } from '../authorized-apps.utils';
import { clientDetailsOf, isListedClient, resolveClientDisplayName } from '../client-display-name';
import { projectConsentTools } from '../consent-tools.helper';
import {
  answerFederatedStep,
  FEDERATED_STEP_FIELD,
  getConfiguredProviders,
  providerAuthorizationEndpoints,
  renderFederatedStep,
} from '../federated-steps';
import { type LocalPrimaryAuth, type UserInfo } from '../instances/instance.local-primary-auth';
import { requiredProviderIds } from '../required-providers.utils';
import { parseFormBody, textsOf } from './form-body.utils';
import {
  browserSigninCookie,
  clearedSigninBindingCookie,
  expandedAuthorizationId,
  INCREMENTAL_OTHER_USER,
  INCREMENTAL_SESSION_SUBJECT,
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
  // From query params
  pendingAuthId: z.string().optional(),
  email: z.string().optional(),
  name: z.string().optional(),
  // From pending authorization record
  clientId: z.string().optional(),
  clientAuthMethod: z.string().optional(),
  /** The client's display name kept on the pending authorization (#1505); absent on older records. */
  clientName: z.string().optional(),
  redirectUri: z.string().optional(),
  scopes: z.array(z.string()).optional(),
  codeChallenge: z.string().optional(),
  originalState: z.string().optional(),
  resource: z.string().optional(),
  // Generated
  authorizationCode: z.string().optional(),
  userSub: z.string().optional(),
  // The subject with its issuer and tenant, for a user of a tenant (`auth.tenant`)
  userQualified: z.string().optional(),
  // The issuer that named `userSub`, as an incremental authorization's ticket carried it
  subjectIssuer: z.string().optional(),
  // Who named `userSub`: this server's login, or as an incremental authorization's ticket carried it
  subjectOrigin: z.enum(['issuer', 'server']).optional(),
  // When the grant starts and its user signed in: this sign-in, or those of a grant expanded without one
  grantTimes: z.object({ startedAt: z.number(), signedInAt: z.number().optional() }).optional(),
  // Checkpoint 3a — custom verification (authenticate()) results.
  // Submitted login fields (built-in email/name + any custom `login.fields`).
  loginFields: z.record(z.string(), z.string()).optional(),
  // Custom claims returned by authenticate(), embedded (namespaced) in the token.
  customClaims: z.record(z.string(), z.unknown()).optional(),
  // Checkpoint 3b — credentials returned by authenticate(), persisted into the
  // per-session credential vault keyed by the minted userSub at code-mint time.
  credentials: z
    .array(
      z.object({
        key: z.string(),
        secret: z.string(),
        metadata: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
  // Progressive/Incremental Authorization
  isIncremental: z.boolean().default(false),
  targetAppId: z.string().optional(),
  targetToolId: z.string().optional(),
  existingSessionId: z.string().optional(),
  existingGrant: z.custom<ExistingGrant>().optional(),
  /** Prior `authorized_apps` claim carried forward on an incremental authorize. */
  priorAuthorizedAppIds: z.array(z.string()).optional(),
  /**
   * The final app-id grant to embed as the minted token's `authorized_apps`
   * claim. Computed by `handleIncrementalAuth` ONLY when incremental auth is
   * enabled; left undefined otherwise so no claim is emitted (preserving the
   * historical allow-all behavior).
   */
  authorizedAppIds: z.array(z.string()).optional(),
  /** On an "authorize this app" link: the user it was made for, whom a federated session keeps. */
  incrementalSubject: z.object({ sub: z.string(), subjectIssuer: z.string().optional() }).optional(),
  // Federated Login
  isFederated: z.boolean().default(false),
  selectedProviders: z.array(z.string()).optional(),
  skippedProviders: z.array(z.string()).optional(),
  // Consent
  consentEnabled: z.boolean().default(false),
  selectedTools: z.array(z.string()).optional(),
  // True when the consent form was submitted (distinguishes an empty selection
  // from a first visit so an empty `requireSelection` submit doesn't loop).
  consentSubmitted: z.boolean().default(false),
  // Anti-CSRF token echoed by a custom `@AuthUi` page (#469). Verified against
  // the token persisted on the pending record when present.
  csrf: z.string().optional(),
  // Hash of the sign-in binding cookie on the pending record, carried into a
  // federated session so the provider callback checks the same browser.
  signinBinding: z.string().optional(),
});

const outputSchema = z.union([HttpRedirectSchema, HttpHtmlSchema]);

const plan = {
  pre: ['checkIpFilter', 'acquireQuota', 'parseInput', 'validatePendingAuth'],
  execute: ['handleIncrementalAuth', 'handleFederatedAuth', 'createAuthorizationCode', 'redirectToClient'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'oauth:callback': FlowRunOptions<
      OauthCallbackFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'oauth:callback' as const;
const Stage = StageHookOf(name);

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
  middleware: {
    // No `method`: the built-in sign-in and consent forms POST here (so a
    // password never lands in a URL); GET stays accepted for custom pages.
    path: '/oauth/callback',
  },
})
export default class OauthCallbackFlow extends FlowBase<typeof name> {
  private logger = this.scope.logger.child('OauthCallbackFlow');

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

    // Extract login form data from the query (GET) or the form body (POST).
    const pendingAuthId = this.readParam(request, 'pending_auth_id');
    const email = this.readParam(request, 'email');
    const name = this.readParam(request, 'name');

    // Checkpoint 3a — gather all submitted login fields (email/name + any custom
    // `login.fields`) for a configured authenticate() verifier. Values come from
    // the GET query and, defensively, a urlencoded POST body. Reserved OAuth
    // control params are excluded so they can't masquerade as login fields.
    const loginFields = this.collectLoginFields(request);

    // Progressive/Incremental Authorization (GHSA-2c4g-9c8x-6m8g).
    //
    // NOTHING about incremental authorization is read from the query here. An
    // incremental callback skips the credential gate, so the decision must come
    // from the pending record the server itself created — see
    // `validatePendingAuth`, which reads it after loading that record. A client
    // claiming `incremental=true` on an ordinary pending record used to walk
    // straight past `authenticate()`.

    // Federated Login Parameters
    const isFederated = this.readParam(request, 'federated') === 'true';
    // providers can be array (multiple checkboxes) or string (single)
    const providersParam = this.readValues(request, 'providers');
    let selectedProviders: string[] | undefined;
    if (providersParam) {
      // A provider named twice is linked once
      selectedProviders = [...new Set(Array.isArray(providersParam) ? providersParam : [providersParam])];
    }

    // Consent Parameters (from POST body or query)
    // Tools can be read from either the query (GET) or a urlencoded POST body
    // (the consent form POSTs back here). `selectedTools` stays `undefined`
    // until the consent form is submitted.
    const toolsParam = this.readValues(request, 'tools');
    let selectedTools: string[] | undefined;
    if (toolsParam) {
      selectedTools = Array.isArray(toolsParam) ? toolsParam : [toolsParam];
    }

    // `consent_submitted` distinguishes "the user submitted the consent form
    // with zero tools checked" (marker present, `selectedTools` empty) from
    // "consent screen not yet shown" (marker absent). Without it an empty
    // submit is indistinguishable from a first visit and would loop.
    const consentSubmitted =
      request.query['consent_submitted'] === '1' || this.readBodyParam(request, 'consent_submitted') === '1';

    // Anti-CSRF token echoed by a custom `@AuthUi` page (#469). Read from query
    // (GET round-trip) or a urlencoded POST body.
    const csrfRaw = request.query['csrf'] ?? this.readBodyParam(request, 'csrf');
    const csrf = typeof csrfRaw === 'string' ? csrfRaw : Array.isArray(csrfRaw) ? csrfRaw[0] : undefined;

    this.state.set({
      pendingAuthId,
      email,
      name,
      isFederated,
      selectedProviders,
      selectedTools,
      consentSubmitted,
      loginFields,
      csrf,
    });

    if (isFederated) {
      this.logger.info(`Federated login callback with ${selectedProviders?.length || 0} selected providers`);
    }

    if (selectedTools && selectedTools.length > 0) {
      this.logger.info(`Consent callback with ${selectedTools.length} selected tools`);
    }
  }

  @Stage('validatePendingAuth')
  async validatePendingAuth() {
    const { pendingAuthId, isFederated, selectedTools, consentSubmitted } = this.state;
    let { email, name, selectedProviders, loginFields } = this.state;

    if (!pendingAuthId) {
      this.logger.warn('Missing pending_auth_id in callback');
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', 'Missing pending_auth_id parameter'), 400));
      return;
    }

    // Retrieve the pending authorization
    const localAuth = this.scope.auth as LocalPrimaryAuth;

    // GHSA-2c4g-9c8x-6m8g — the pending record is loaded BEFORE any gate runs,
    // because the gates below branch on whether this is an incremental
    // authorization and that answer must come from server-side state. The
    // record is written by the authorize flow only after it claimed a valid,
    // single-use, server-signed incremental ticket, so `isIncremental` here
    // means "an already-authenticated caller is expanding a grant" — the one
    // case where skipping the credential gate is correct.
    const pendingAuth = await localAuth.authorizationStore.getPendingAuthorization(pendingAuthId);

    // In remote mode a sign-in finishes at the provider, never here
    const { auth: authOptions } = this.scope.metadata;
    if (!pendingAuth || (authOptions && isRemoteMode(authOptions))) {
      this.logger.warn(`Callback refused: no pending authorization to complete here: ${signInIdHash(pendingAuthId)}`);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('invalid_request', 'Authorization request has expired. Please try again.'),
          400,
        ),
      );
      return;
    }

    // The sign-in continues only in the browser that started it (RFC 9700
    // §4.7): the one `/oauth/authorize` gave the binding cookie of this pending
    // authorization. Anyone may learn a `pending_auth_id` (they can start their
    // own sign-in); only that browser holds the cookie.
    if (!requestHoldsSigninBinding(this.rawInput.request, pendingAuth.id, pendingAuth.signinBinding)) {
      this.logger.warn('Callback without the sign-in binding cookie of its pending authorization; refused');
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', SIGNIN_BINDING_REFUSED), 400));
      return;
    }
    this.state.set('signinBinding', pendingAuth.signinBinding);

    // A sign-in continues only at the app whose authorize endpoint started it.
    if (
      !isOwnResource(
        pendingAuth.resource,
        computeResource(this.rawInput.request, this.scope.entryPath, this.scope.routeBase),
      )
    ) {
      this.logger.warn("Callback for a sign-in started at another app's authorize endpoint; refused");
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', SIGNED_IN_ELSEWHERE), 400));
      return;
    }

    // An incremental callback must ALSO carry the subject the ticket proved;
    // without it there is no verified identity to mint for, so treat the
    // request as an ordinary login rather than trusting a half-formed record.
    const isIncremental = pendingAuth.isIncremental === true && typeof pendingAuth.incrementalSub === 'string';
    const targetAppId = isIncremental ? pendingAuth.targetAppId : undefined;
    this.state.set({ isIncremental, targetAppId });
    if (isIncremental) {
      this.logger.info(`Incremental auth callback for app: ${requestTextForLog(targetAppId)}`);
    }
    // Unless the authorize step found this browser signed in as the ticket's user (or `requireSignIn` is false), the
    // user signs in as on any sign-in, and must be the ticket's user
    const skipsSignIn = isIncremental && pendingAuth.incrementalWithoutSignIn === true;

    // A sign-in the provider picker started (not an incremental one, which renders its own page).
    const answersPicker = !isIncremental && !!pendingAuth.federatedLogin;

    // The picker shows one provider per page: each step is answered on the pending record, and the last one
    // goes on as a picker submission with the providers the steps linked.
    const answersSteps = !isIncremental && pendingAuth.federatedLogin?.currentStep !== undefined;
    if (answersSteps) {
      const stepSelection = await this.answerStepPage(pendingAuth);
      if (!stepSelection) return;
      selectedProviders = stepSelection;
      if (loginFields) {
        const { [FEDERATED_STEP_FIELD]: _step, ...fields } = loginFields;
        loginFields = fields;
      }
    }

    // Checkpoint 3a — a configured custom `authenticate` verifier takes over the
    // login-completion decision. When it is set, the built-in email requirement
    // no longer applies (the verifier owns required-field semantics via
    // `login.fields`).
    const localOptions = localAuth.options as {
      requireEmail?: boolean;
      anonymousSubject?: string;
      login?: LoginConfig;
      consent?: ConsentConfig;
      authenticate?: (
        input: { fields: Record<string, string> },
        ctx: AuthenticateContext,
      ) => Promise<AuthenticateResult>;
    };
    const authenticateFn = typeof localOptions.authenticate === 'function' ? localOptions.authenticate : undefined;

    // #263 — a sign-in verified before the consent screen. The consent form
    // carries no login fields: the verified sign-in is sealed on the pending
    // record, and the consent submission completes it instead of running the
    // credential gate again on fields round-tripped through the browser.
    const storedLogin =
      !skipsSignIn && pendingAuth.verifiedLogin
        ? openPendingLogin(localAuth.secret, pendingAuth.id, pendingAuth.verifiedLogin)
        : undefined;
    // With `requireSignIn`, an incremental record completes only from a sign-in made here, never from a ticket profile
    const verifiedLogin = isIncremental && !storedLogin?.signedIn ? undefined : storedLogin;
    if (storedLogin && !verifiedLogin) pendingAuth.verifiedLogin = undefined;
    if (verifiedLogin) {
      email = verifiedLogin.email;
      name = verifiedLogin.name;
      this.state.set({ email, name });
      if (verifiedLogin.claims) this.state.set('customClaims', verifiedLogin.claims);
      if (verifiedLogin.credentials?.length) this.state.set('credentials', verifiedLogin.credentials);
    }

    const signedInAt = verifiedLogin?.signedInAt ?? Date.now();
    this.state.set(
      'grantTimes',
      skipsSignIn
        ? (pendingAuth.incrementalGrantTimes ?? { startedAt: Date.now() })
        : { startedAt: signedInAt, signedInAt },
    );

    // An incremental grant keeps the email, name and custom claims its ticket proved, never ones submitted with the form.
    if (skipsSignIn) {
      const ticketLogin = pendingAuth.verifiedLogin
        ? openPendingLogin(localAuth.secret, pendingAuth.id, pendingAuth.verifiedLogin)
        : undefined;
      const provenLogin = ticketLogin?.sub === pendingAuth.incrementalSub ? ticketLogin : undefined;
      if (isAssertionGrantToken(provenLogin?.claims ?? {})) {
        this.logger.warn('Incremental authorization refused: the grant it expands is not from a sign-in');
        this.respond(this.htmlPage(this.renderErrorPage('access_denied', 'This link cannot add an app'), 400));
        return;
      }
      email = provenLogin?.email;
      name = provenLogin?.name;
      this.state.set({ email, name });
      if (provenLogin?.claims) this.state.set('customClaims', provenLogin.claims);
    }

    // #468 — email opt-out for single-operator local setups.
    // `requireEmail` defaults to true (historical behavior). When explicitly
    // false, a non-incremental login without an email is allowed and the code
    // is minted against a stable anonymous subject (see createAuthorizationCode
    // below). For incremental auth email was never required. A custom
    // `authenticate` verifier bypasses this check entirely.
    const requireEmail = localOptions.requireEmail ?? true;
    if (!verifiedLogin && !authenticateFn && !skipsSignIn && !email && requireEmail) {
      this.logger.warn('Missing email in callback');
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', 'Email is required'), 400));
      return;
    }

    // CSRF gate (#469): a custom `@AuthUi` page, or the built-in consent
    // screen, persisted a CSRF token on the pending record. The submit MUST echo
    // a matching token. A consent re-render keeps the SAME pending id + token,
    // so the resubmit still validates.
    if (pendingAuth.authUiCsrf) {
      const submitted = this.state.csrf;
      if (!submitted || !timingSafeEqualStr(pendingAuth.authUiCsrf, submitted)) {
        this.logger.warn('Auth-UI CSRF token mismatch on callback');
        this.respond(this.htmlPage(this.renderErrorPage('invalid_request', 'Invalid or missing CSRF token'), 400));
        return;
      }
    }

    // CSRF defense-in-depth for the BUILT-IN login/consent submission. The
    // built-in pages are served by THIS server and submit back to
    // `/oauth/callback`, so a legitimate submission is always same-origin.
    // A cross-site login-CSRF/fixation attempt carries the attacker page's
    // `Origin` (set by the browser, unforgeable by script), so we reject a
    // state-changing submission whose present `Origin`/`Referer` names a
    // different host. This backstops the built-in path, which — unlike the
    // custom `@AuthUi` path above — carries no browser-bound CSRF token yet.
    // (When neither header is present we do NOT block, to avoid breaking
    // header-stripped GET navigations; the complete fix additionally embeds a
    // per-request token in the built-in login form — see security notes.)
    if (this.isCrossOriginSubmission()) {
      this.logger.warn('Cross-origin login submission rejected (CSRF)');
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', 'Cross-origin request blocked'), 400));
      return;
    }

    // Generate a user sub from email (in production, this would come from a user database)
    // For incremental auth, we might need to use existing session's user sub.
    // #468 — when email is opted out (requireEmail=false) and none was provided
    // for a non-incremental login, derive a STABLE anonymous sub from the
    // configured subject so the single operator keeps a consistent identity and
    // a code can still be minted (createAuthorizationCode requires userSub).
    //
    // Progressive/Incremental authorization: an incremental authorize is for an
    // ALREADY-authenticated user, so it must reuse that stable identity rather
    // than re-running login. With the single-operator local model the identity
    // is the configured anonymous subject (the same value the operator's initial
    // login derived), so we derive it here too when no email is supplied. This
    // keeps the expanded token's `sub` identical to the original session's.
    let userSub: string | undefined;
    // Set when the subject was made up for this sign-in alone (`login.subject` per-session, no `sub` returned)
    let sessionSubject = false;
    if (skipsSignIn) {
      // The ticket proved exactly who this is; the grant expands for THAT
      // subject and no other. Never fall back to the anonymous subject here —
      // deriving it from a request parameter is what made the operator's
      // identity forgeable (GHSA-2c4g-9c8x-6m8g).
      userSub = pendingAuth.incrementalSub;
    } else if (verifiedLogin) {
      userSub = verifiedLogin.sub;
    } else if (email) {
      userSub = this.generateUserSub(email);
    } else if (!requireEmail) {
      const anonymousSubject = localOptions.anonymousSubject ?? 'local-operator';
      userSub = this.generateUserSub(anonymousSubject);
    } else {
      userSub = undefined;
    }

    // Checkpoint 3a — run the custom verifier (non-incremental logins only).
    // On success, derive the subject (explicit `sub` → subject strategy) and
    // stash custom claims for the minted token. On
    // failure, re-render the login page with the error instead of proceeding.
    if (authenticateFn && !skipsSignIn && !verifiedLogin) {
      const retryAfter = localAuth.countAttempt?.('sign-in');
      if (retryAfter !== undefined) {
        this.logger.warn(
          'Too many failed sign-ins from one address: the sign-in is refused. ' +
            'Behind a proxy, users share its address unless FRONTMCP_TRUST_PROXY=1 is set.',
        );
        const page = this.htmlPage(
          this.renderErrorPage('access_denied', 'Too many failed sign-ins. Try again in a few minutes.'),
          429,
        );
        this.respond({ ...page, headers: { ...page.headers, 'Retry-After': String(retryAfter) } });
        return;
      }
      const result = await this.runAuthenticate(authenticateFn, loginFields ?? {}, pendingAuth);
      if (result.ok) localAuth.attemptSucceeded?.('sign-in');
      if (!result.ok && answersSteps) {
        const clientName = await resolveClientDisplayName(this.scope, pendingAuth);
        this.respond(renderFederatedStep(this.scope, pendingAuth, { clientName, error: result.message }));
        return;
      }
      if (!result.ok) {
        // The login page shown again carries no provider selection: keep the one submitted for the retry.
        if (answersPicker && pendingAuth.federatedLogin && selectedProviders) {
          pendingAuth.federatedLogin.selectedProviderIds = selectedProviders;
          await localAuth.authorizationStore.updatePendingAuthorization(pendingAuth);
        }
        // Keep the pending auth alive so the user can retry on the re-rendered page.
        this.respond(await this.loginRetryPage(pendingAuth, localOptions.login, loginFields ?? {}, result.message));
        return;
      }
      const accountSubject = result.sub ?? this.accountSubjectOf(localOptions.login, loginFields ?? {});
      sessionSubject = accountSubject === undefined;
      userSub = accountSubject ?? randomUUID();
      // The verifier names the user's email and name; a typed one counts only from a field of the form
      const typed = typedProfile(localOptions.login, { email, name }, { providerPicker: answersPicker });
      const profile = verifiedProfile(result.claims, typed);
      email = profile.email;
      name = profile.name;
      this.state.set({ email, name });
      if (profile.claims) {
        this.state.set('customClaims', profile.claims);
      }
      // Checkpoint 3b — stash credentials returned by authenticate() so they can
      // be persisted into the per-session vault keyed by the minted userSub at
      // code-mint time (createAuthorizationCode). Each credential is validated to
      // have a string key + secret; malformed entries are dropped.
      if (Array.isArray(result.credentials) && result.credentials.length > 0) {
        const creds = result.credentials.filter(
          (c): c is { key: string; secret: string; metadata?: Record<string, unknown> } =>
            !!c && typeof c.key === 'string' && typeof c.secret === 'string',
        );
        if (creds.length > 0) {
          this.state.set('credentials', creds);
        }
      }
    }

    // An "authorize this app" link adds the app only for the user it was made for
    const signInResult =
      isIncremental && !skipsSignIn
        ? checkIncrementalSignIn(
            { sub: pendingAuth.incrementalSub ?? '', subjectIssuer: pendingAuth.incrementalSubjectIssuer },
            { sub: userSub ?? '' },
            { ownIssuer: localAuth.ownSubjectIssuer(), perSessionSubject: sessionSubject },
          )
        : 'accepted';
    if (signInResult !== 'accepted') {
      await localAuth.authorizationStore.deletePendingAuthorization(pendingAuthId);
      if (signInResult === 'per-session-subject') {
        this.logger.warn(
          'Incremental authorization refused: incrementalAuth.requireSignIn needs the same subject on every sign-in ' +
            "of a user; return sub from authenticate(), or set login.subject to { strategy: 'per-account', fromField }",
        );
        this.respond(this.htmlPage(this.renderErrorPage('server_error', INCREMENTAL_SESSION_SUBJECT), 500));
        return;
      }
      this.logger.warn('Incremental authorization refused: another user signed in than the one the link was made for');
      this.respond(this.htmlPage(this.renderErrorPage('access_denied', INCREMENTAL_OTHER_USER), 400));
      return;
    }

    // No verifier checked the typed email: the token says so
    if (!authenticateFn && !skipsSignIn && !verifiedLogin && email) {
      this.state.set('customClaims', { ...this.state.customClaims, email_verified: false });
    }

    if (userSub && localAuth.isReservedPersonSubject?.(userSub)) {
      this.logger.warn('Sign-in refused: the subject is in a namespace reserved for agent or workload tokens');
      this.respond(this.htmlPage(this.renderErrorPage('access_denied', 'This account cannot sign in here'), 400));
      return;
    }

    // Validate federated login is enabled for this authorization request
    if (isFederated && !pendingAuth.federatedLogin) {
      this.logger.warn('Federated login not enabled for this authorization request');
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', 'Federated login not enabled'), 400));
      return;
    }

    // Calculate skipped providers from federated login. Every submission completing a sign-in the provider
    // picker started is held to its rules, with or without `federated=true`.
    let skippedProviders: string[] | undefined;
    if ((isFederated || answersPicker) && pendingAuth.federatedLogin) {
      // Gate JWT issuance on the configured threshold. When top-level
      // `auth.providers` are declared, the default minimum is 1 ("no JWT until
      // ≥1 linked"); `federatedAuth.minProviders` raises it. The app-level
      // federation path (no configured providers) keeps the historical ≥1 rule.
      const federatedConfig = (localAuth.options as { federatedAuth?: { minProviders?: number } }).federatedAuth;
      // Default minimum is 1 in both the configured-providers and the legacy
      // app-level federation paths (historical "≥1 selected" behavior).
      const minProviders = federatedConfig?.minProviders ?? 1;
      const requiredProviders = requiredProviderIds(this.scope.auth?.options, this.scope.apps.getApps());

      // The login page shown again after a refused authenticate() completes the selection kept then.
      selectedProviders ??= pendingAuth.federatedLogin.selectedProviderIds;
      if (selectedProviders) selectedProviders = [...new Set(selectedProviders)];
      const selected = selectedProviders ?? [];

      // Refuse to mint a token until the minimum number of providers is linked.
      if (selected.length < minProviders) {
        this.logger.warn(`Insufficient federated providers selected: ${selected.length} < ${minProviders}`);
        this.respond(
          this.htmlPage(
            this.renderErrorPage(
              'invalid_request',
              `At least ${minProviders} provider${minProviders === 1 ? '' : 's'} must be linked`,
            ),
            400,
          ),
        );
        return;
      }

      const allProviders = pendingAuth.federatedLogin.providerIds;

      // Validate selectedProviders against allowed providerIds
      const invalidProviders = selected.filter((id) => !allProviders.includes(id));
      if (invalidProviders.length > 0) {
        this.logger.warn(`Invalid provider IDs: ${errorMessageForLog(invalidProviders.join(', '))}`);
        this.respond(this.htmlPage(this.renderErrorPage('invalid_request', 'Invalid provider selection'), 400));
        return;
      }

      // Require every required provider (`requiredProviders`, and app providers
      // under `incrementalAuth.allowSkip: false`) to be among the selected set.
      const missingRequired = requiredProviders.filter((id) => !selected.includes(id));
      if (missingRequired.length > 0) {
        this.logger.warn(`Missing required providers: ${missingRequired.join(', ')}`);
        this.respond(
          this.htmlPage(
            this.renderErrorPage('invalid_request', `Required provider(s) not linked: ${missingRequired.join(', ')}`),
            400,
          ),
        );
        return;
      }

      skippedProviders = allProviders.filter((id) => !selected.includes(id));
    }

    // ----- Consent gate -----
    // Get consent state from the pending record (set by the authorize flow) and
    // the consent config (flags) from the local auth options.
    const consentEnabled = pendingAuth.consent?.enabled ?? false;
    const consentConfig = localOptions.consent;
    const excludedTools = consentConfig?.excludedTools ?? [];
    // The offerable set = what the authorize flow stored (already excludes
    // `excludedTools`). Excluded tools are always available and never required.
    const availableToolIds = pendingAuth.consent?.availableToolIds ?? [];

    // Federated logins mint in the provider-callback flow AFTER all providers
    // are linked; consent for federated is shown there (or routed back here with
    // a selection). An incremental authorization always mints here, so the
    // callback runs the consent gate for it and for the non-federated local login.
    const effectiveFederated = isFederated || !!pendingAuth.federatedLogin;
    const consentGateApplies = consentEnabled && (isIncremental || !effectiveFederated);

    // `rememberConsent` (default true): reuse a prior per-(user, client) tool
    // selection so a returning user is not re-prompted unless a NEW tool appeared.
    const rememberConsent = consentConfig?.rememberConsent ?? true;

    // The sign-in this submission verified, kept server-side while the consent
    // screen is shown (#263): the consent form itself carries no login fields.
    const signIn: PendingLoginState | undefined = userSub
      ? {
          sub: userSub,
          email,
          name,
          claims: this.state.customClaims,
          credentials: this.state.credentials,
          ...(!skipsSignIn && { signedIn: true, signedInAt: this.state.grantTimes?.signedInAt }),
        }
      : undefined;
    const subjectIssuer = skipsSignIn ? pendingAuth.incrementalSubjectIssuer : undefined;
    const subjectOrigin = skipsSignIn ? pendingAuth.incrementalSubjectOrigin : 'server';
    // Refused before any remembered consent is read or written, as the code exchange would refuse its grant
    if (skipsSignIn && !localAuth.acceptsGrantSubject({ subjectIssuer, subjectOrigin })) {
      this.logger.warn('Incremental authorization refused: its record does not name who named its user');
      await localAuth.authorizationStore.deletePendingAuthorization(pendingAuthId);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('access_denied', 'Sign in again: this sign-in does not name the issuer of your account'),
          400,
        ),
      );
      return;
    }
    const consentUser =
      userSub && consentGateApplies
        ? this.rememberedUserOf(localAuth, { sub: userSub, subjectIssuer, subjectOrigin, email, name }, pendingAuth)
        : undefined;
    const consentDestination = consentDestinationOf(pendingAuth.redirectUri);

    let finalSelectedTools = availableToolIds;
    // True when a remembered selection lets us skip the consent screen entirely
    // (it is already reconciled against the current available set, so Step 2
    // validation/requireSelection is bypassed for this minting pass).
    let rememberSkip = false;

    // Step 0 (rememberConsent): on a first visit (no submission yet), consult the
    // remembered record for this user, client and destination.
    if (consentGateApplies && rememberConsent && consentUser && !consentSubmitted && selectedTools === undefined) {
      const remembered = await localAuth.consentStore.get(consentUser, pendingAuth.clientId, consentDestination);
      if (remembered) {
        const seen = new Set(remembered.seenToolIds);
        const hasNewTool = availableToolIds.some((id) => !seen.has(id));
        if (!hasNewTool) {
          // No new tools since the last consent → SKIP the screen and mint with
          // the remembered selection narrowed to what is still available (+ the
          // always-available excludedTools, merged below).
          const stillSelected = remembered.selectedToolIds.filter((id) => availableToolIds.includes(id));
          this.logger.info('rememberConsent: prior selection reused — skipping consent screen');
          // The reconciled selection (+ always-available excludedTools) is what
          // gets written into state.selectedTools by the final state.set below.
          finalSelectedTools = [...new Set([...stillSelected, ...excludedTools])];
          rememberSkip = true;
        } else {
          // A new tool appeared → re-render the screen PRE-FILLED with the
          // remembered selection so the user decides about the new one (a newly
          // added tool is never silently granted).
          this.logger.info('rememberConsent: new tool detected — re-prompting pre-filled with prior selection');
          if (!(await this.keepSignInForConsent(pendingAuth, signIn))) return;
          this.respond(
            this.htmlPage(
              await this.renderConsentScreen(
                pendingAuth,
                consentConfig,
                { email, name },
                undefined,
                remembered.selectedToolIds,
              ),
            ),
          );
          return;
        }
      }
    }

    // Step 1: consent enabled but the user has not yet submitted a selection →
    // render the consent screen. Do NOT delete the pending authorization; the
    // consent form POSTs back to this same endpoint with its token + `tools=`,
    // and the sign-in verified here completes from the pending record.
    if (consentGateApplies && !rememberSkip && !consentSubmitted && selectedTools === undefined) {
      this.logger.info('Consent enabled and not yet submitted — rendering consent screen');
      if (!(await this.keepSignInForConsent(pendingAuth, signIn))) return;
      // Custom `@AuthUi({ slot: 'consent' })` renderer takes over when registered.
      if (await this.tryRenderCustomConsent(pendingAuth, consentConfig)) return;
      this.respond(this.htmlPage(await this.renderConsentScreen(pendingAuth, consentConfig, { email, name })));
      return;
    }

    // Step 2: a selection was submitted (or consent is disabled / auto).
    if (consentGateApplies && !rememberSkip) {
      const submitted = [...new Set(selectedTools ?? [])];

      // Reject any tool id that was not offered (excluded tools are never valid
      // selections — they are always available without being selected).
      const invalidToolIds = submitted.filter((toolId) => !availableToolIds.includes(toolId));
      if (invalidToolIds.length > 0) {
        this.logger.warn(`Invalid consent tool selection: ${errorMessageForLog(invalidToolIds.join(', '))}`);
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

      // `requireSelection` (default true): an empty submit is rejected by
      // re-rendering the consent screen with an error instead of minting a
      // token with zero tools. The pending authorization is kept alive.
      const requireSelection = consentConfig?.requireSelection ?? true;
      if (requireSelection && submitted.length === 0) {
        this.logger.info('Consent submitted with no tools selected — re-rendering with requireSelection error');
        if (!(await this.keepSignInForConsent(pendingAuth, signIn))) return;
        this.respond(
          this.htmlPage(
            await this.renderConsentScreen(
              pendingAuth,
              consentConfig,
              { email, name },
              'Please select at least one tool to continue.',
            ),
          ),
        );
        return;
      }

      // Persist the selection so a later login for the same user, client and destination can
      // reuse it (rememberConsent). `seenToolIds` records the full offered set so
      // a newly-added tool re-prompts instead of being silently granted. No PII
      // is stored — only the opaque subject, client id, and tool ids.
      if (rememberConsent && consentUser) {
        try {
          await localAuth.consentStore.set({
            ...consentRecordUser(consentUser),
            clientId: pendingAuth.clientId,
            destination: consentDestination,
            selectedToolIds: submitted,
            seenToolIds: availableToolIds,
            updatedAt: Date.now(),
          });
        } catch (err) {
          // Remembering is best-effort: a store failure must not block minting.
          this.logger.warn('rememberConsent: failed to persist selection', err);
        }
      }

      // The minted token's consent set is the user's selection PLUS the always
      // available `excludedTools` (which are enforced as allowed at call time).
      finalSelectedTools = [...new Set([...submitted, ...excludedTools])];
    }

    this.state.set({
      clientId: pendingAuth.clientId,
      clientAuthMethod: pendingAuth.clientAuthMethod,
      clientName: pendingAuth.clientName,
      redirectUri: pendingAuth.redirectUri,
      scopes: pendingAuth.scopes,
      codeChallenge: pendingAuth.pkce.challenge,
      originalState: pendingAuth.state,
      resource: pendingAuth.resource,
      userSub,
      subjectIssuer,
      subjectOrigin,
      // Progressive/Incremental Authorization — from the pending record ONLY.
      // `isIncremental` was derived above from the record plus its proven
      // subject; OR-ing a client-supplied flag in here is what let a caller
      // override the server's `false` (GHSA-2c4g-9c8x-6m8g).
      isIncremental,
      incrementalSubject:
        isIncremental && pendingAuth.incrementalSub
          ? {
              sub: pendingAuth.incrementalSub,
              ...(pendingAuth.incrementalSubjectIssuer !== undefined && {
                subjectIssuer: pendingAuth.incrementalSubjectIssuer,
              }),
            }
          : undefined,
      targetAppId,
      targetToolId: isIncremental ? pendingAuth.targetToolId : undefined,
      existingSessionId: pendingAuth.existingSessionId,
      existingGrant: isIncremental ? pendingAuth.existingGrant : undefined,
      priorAuthorizedAppIds: pendingAuth.priorAuthorizedAppIds,
      // Federated Login
      isFederated: effectiveFederated,
      selectedProviders: selectedProviders,
      skippedProviders: skippedProviders,
      // Consent
      consentEnabled,
      selectedTools: finalSelectedTools,
    });

    // Claim the pending authorization (only now that we are proceeding to
    // mint — the consent-render branches above return WITHOUT deleting it).
    // Of submissions that arrive together, one gets a code.
    if (!(await localAuth.authorizationStore.deletePendingAuthorization(pendingAuthId))) {
      this.logger.warn(`Callback refused: the sign-in was completed already: ${signInIdHash(pendingAuthId)}`);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('invalid_request', 'This sign-in was completed already. Please try again.'),
          400,
        ),
      );
    }
  }

  /**
   * Compute the progressive/incremental authorization grant for the minted
   * token (the `authorized_apps` claim).
   *
   * EXPANSION model (claim-based, enforceable — mirrors how consent/federated
   * grants already work in this codebase): the authorized-app set lives in the
   * minted token's `authorized_apps` claim, which `checkToolAuthorization`
   * enforces. Both the initial login and an incremental authorize mint a token
   * via the normal code exchange; the difference is the computed grant:
   *
   *  - INITIAL login: grant = the apps the client requested via `apps=`
   *    (`priorAuthorizedAppIds`); if none requested, grant ALL scope apps (a
   *    plain login keeps working for everything). A sign-in through the
   *    provider picker leaves out the apps whose own provider it skipped.
   *  - INCREMENTAL authorize (`mode=incremental&app=B`): grant = the prior apps
   *    (carried forward via `apps=`) UNION the newly-authorized `targetAppId`.
   *    So after authorizing app B, a `tools/call` on B's tool succeeds while app
   *    A keeps working — WITHOUT re-authorizing A.
   *
   * This stage ONLY emits a grant when `incrementalAuth.enabled` is true for an
   * orchestrated scope. When incremental auth is disabled or the scope is not
   * orchestrated, it leaves `authorizedAppIds` undefined → NO `authorized_apps`
   * claim is minted → NO app-level gating (the historical allow-all behavior is
   * preserved exactly). A federated sign-in carries the grant in its federated
   * session, and the provider callback mints it.
   *
   * Unknown app ids (not present in the scope) are dropped so a client can never
   * forge a grant to a non-existent app; app-level gating is per-real-app, so a
   * bogus id is harmless anyway.
   */
  @Stage('handleIncrementalAuth')
  async handleIncrementalAuth() {
    const { isIncremental, targetAppId, priorAuthorizedAppIds, skippedProviders } = this.state;
    const authOptions = this.scope.auth?.options;
    const apps = this.scope.apps.getApps();

    if (isIncremental && targetAppId) {
      const grant = initialAuthorizedApps(authOptions, apps, [...(priorAuthorizedAppIds ?? []), targetAppId]);
      if (!grant) return;
      if (!grant.includes(targetAppId)) {
        this.logger.warn(
          `Incremental auth: target app "${requestTextForLog(targetAppId)}" is not a known app — ignoring expansion`,
        );
      }
      this.logger.info(`Incremental auth: granting [${grant.join(', ')}] (target "${requestTextForLog(targetAppId)}")`);
      this.state.set('authorizedAppIds', grant);
      return;
    }

    const requested = initialAuthorizedApps(authOptions, apps, priorAuthorizedAppIds);
    if (!requested) return;
    const grant = withoutSkippedApps(requested, apps, skippedProviders);
    this.logger.info(`Incremental auth enabled: initial grant [${grant.join(', ')}]`);
    this.state.set('authorizedAppIds', grant);
  }

  /**
   * Handle federated authentication - start provider chain
   * When user selects providers on federated login page, we need to:
   * 1. Create a federated session to track progress
   * 2. Start OAuth flow with the first selected provider
   * 3. Chain through remaining providers
   */
  @Stage('handleFederatedAuth')
  async handleFederatedAuth() {
    const {
      isFederated,
      selectedProviders,
      email,
      name,
      userSub,
      subjectIssuer,
      subjectOrigin,
      codeChallenge,
      clientId,
      redirectUri,
      scopes,
      originalState,
      resource,
      authorizedAppIds,
    } = this.state;

    // Skip if not federated auth or no providers selected
    if (!isFederated || !selectedProviders || selectedProviders.length === 0) {
      return;
    }

    const localAuth = this.scope.auth as LocalPrimaryAuth;

    // `__parent__` is this server's own sign-in, already done; the others sign in upstream.
    const upstreamProviders = selectedProviders.filter((id) => id !== '__parent__');
    const unconfigured = upstreamProviders.filter((id) => !localAuth.getProviderConfig(id));
    if (
      unconfigured.length === upstreamProviders.length &&
      getConfiguredProviders(this.scope.metadata.auth).length === 0
    ) {
      // The app-level picker: no provider here signs in upstream, the selection only sets the app grant.
      this.logger.info('No selected provider signs in upstream here; continuing with this server sign-in');
      this.state.set({ isFederated: false, selectedProviders: undefined, skippedProviders: undefined });
      return;
    }
    if (unconfigured.length > 0) {
      this.logger.warn(
        `Federated auth refused: no upstream sign-in is configured for ${errorMessageForLog(unconfigured.join(', '))}`,
      );
      this.respond(
        this.htmlPage(
          this.renderErrorPage(
            'invalid_request',
            `Provider(s) ${unconfigured.join(', ')} cannot be linked on this server. Choose other providers.`,
          ),
          400,
        ),
      );
      return;
    }

    // For federated auth, we need to create a session and start the provider chain
    // instead of immediately creating an authorization code
    this.logger.info(`Starting federated auth with ${upstreamProviders.length} providers`);

    const sessionStore = localAuth.federatedSessionStore;

    if (
      !sessionStore ||
      typeof sessionStore.store !== 'function' ||
      typeof sessionStore.update !== 'function' ||
      typeof sessionStore.delete !== 'function'
    ) {
      this.logger.error('Federated session store not configured');
      this.respond(this.htmlPage(this.renderErrorPage('server_error', 'Federated authentication not configured'), 500));
      return;
    }

    // Validate required fields
    if (!codeChallenge || !clientId || !redirectUri) {
      this.logger.error('Missing required fields for federated auth');
      this.respond(this.htmlPage(this.renderErrorPage('server_error', 'Authorization request incomplete'), 500));
      return;
    }

    // With `federatedAuth.subjectFrom: 'provider'` the first provider linked names the user, and so the sign-in
    const providerNamesUser = subjectFromProvider(
      (this.scope.auth as LocalPrimaryAuth).options,
      this.state.isIncremental,
    );

    // Create federated session using type-safe factory function
    const federatedSession = createFederatedAuthSession({
      pendingAuthId: this.state.required.pendingAuthId || randomUUID(),
      clientId,
      redirectUri,
      scopes: scopes ?? [],
      state: originalState,
      resource,
      userInfo: providerNamesUser
        ? {}
        : {
            email,
            name,
            sub: userSub,
            ...(subjectIssuer !== undefined && { subjectIssuer }),
            ...(subjectOrigin !== undefined && { subjectOrigin }),
            ...(this.state.customClaims?.['email_verified'] === false && { emailVerified: false }),
          },
      // What the verifier returned holds for the user it verified
      ...(!providerNamesUser && { customClaims: this.state.customClaims, credentials: this.state.credentials }),
      frontmcpPkce: {
        challenge: codeChallenge,
        method: 'S256',
      },
      providerIds: upstreamProviders,
      // The provider callback checks the same browser binding.
      signinBinding: this.state.signinBinding,
      authorizedAppIds,
      clientAuthMethod: this.state.clientAuthMethod,
      // The provider callback's consent screen shows the same name.
      clientName: await resolveClientDisplayName(this.scope, { clientId, clientName: this.state.clientName }),
      // The provider callback refuses another user, and sets no sign-in cookie for this grant
      ...(this.state.incrementalSubject && { incrementalSubject: this.state.incrementalSubject }),
      existingGrant: this.state.existingGrant,
      grantTimes: providerNamesUser ? undefined : this.state.grantTimes,
    });

    // Store the session
    await sessionStore.store(federatedSession);
    this.logger.info(
      `Created federated session ${signInIdHash(federatedSession.id)} for sign-in ${signInIdHash(federatedSession.pendingAuthId)}`,
    );

    // Get first provider and start OAuth flow
    const firstProviderId = upstreamProviders[0];

    // Generate PKCE for the provider
    const verifier = generateCodeVerifier();
    const challenge = sha256Base64url(verifier);
    const pkce: ProviderPkce = {
      verifier,
      challenge,
      method: 'S256',
    };

    // Generate state for provider
    const providerState = `federated:${federatedSession.id}:${randomUUID()}`;

    // Start the provider in the session
    startNextProvider(federatedSession, pkce, providerState);

    // Update session with current provider info
    await sessionStore.update(federatedSession);

    // Build redirect URL to first provider
    const redirectUrl = await localAuth.buildProviderAuthorizeUrl(firstProviderId, {
      state: providerState,
      codeChallenge: pkce.challenge,
      codeChallengeMethod: 'S256',
    });

    if (!redirectUrl) {
      this.logger.error(`Failed to build authorize URL for provider: ${firstProviderId}`);
      await sessionStore.delete(federatedSession.id);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('server_error', `Failed to initiate auth with provider: ${firstProviderId}`),
          500,
        ),
      );
      return;
    }

    this.logger.info(`Redirecting to first provider: ${firstProviderId}`);
    this.respond(httpRespond.redirect(redirectUrl));
  }

  @Stage('createAuthorizationCode')
  async createAuthorizationCode() {
    // Read from the non-throwing state proxy: only clientId/redirectUri/codeChallenge/userSub
    // are truly required (validated explicitly below). The rest are optional, and reading an
    // undefined optional field off `state.required` throws InvokeStateMissingKeyError → a 500
    // on every non-federated local login (no `resource`/`name`/`selectedProviders`/…).
    const {
      clientId,
      redirectUri,
      scopes,
      codeChallenge,
      originalState,
      resource,
      email,
      name,
      userSub,
      subjectIssuer,
      subjectOrigin,
      // Consent and Federated Login
      consentEnabled,
      selectedTools,
      isFederated,
      selectedProviders,
      skippedProviders,
      // Progressive/Incremental authorization grant (computed in handleIncrementalAuth)
      authorizedAppIds,
      // Checkpoint 3a — custom claims from authenticate()
      customClaims,
      // Checkpoint 3b — credentials from authenticate()
      credentials,
      isIncremental,
      existingGrant,
      grantTimes,
    } = this.state;

    // Validate required fields before creating authorization code
    if (!clientId || !redirectUri || !codeChallenge || !userSub) {
      const missingFields = [
        !clientId && 'clientId',
        !redirectUri && 'redirectUri',
        !codeChallenge && 'codeChallenge',
        !userSub && 'userSub',
      ].filter(Boolean);
      this.logger.error(`Missing required fields for authorization code: ${missingFields.join(', ')}`);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('server_error', 'Authorization request is incomplete. Please try again.'),
          500,
        ),
      );
      return;
    }

    const localAuth = this.scope.auth as LocalPrimaryAuth;
    // Who the session vault keeps this sign-in's credentials for, and who the browser's sign-in cookie names
    const vaultOwner = signedInOwnerOf(
      localAuth,
      this.rawInput.request,
      { sub: userSub, subjectIssuer, subjectOrigin, email, name },
      scopes ?? [],
      {
        audience: resource,
        consentMetadata: {
          selectedToolIds: selectedTools,
          selectedProviderIds: selectedProviders,
          skippedProviderIds: skippedProviders,
          consentEnabled,
          federatedLoginUsed: isFederated,
          authorizedAppIds,
          customClaims,
        },
      },
    );
    if (isQualifiedUser(vaultOwner)) this.state.set('userQualified', vaultOwner.qualified);

    const startsWithEmptyVault = (!credentials || credentials.length === 0) && !isIncremental;
    if (startsWithEmptyVault && !(await this.rotateExistingVault(localAuth, vaultOwner))) {
      this.respond(
        this.htmlPage(this.renderErrorPage('server_error', 'Could not start a new session. Please try again.'), 500),
      );
      return;
    }

    // Create the authorization code with consent/federated data
    const code = await localAuth.createAuthorizationCode({
      clientId,
      redirectUri,
      scopes: scopes ?? [],
      codeChallenge,
      userSub,
      subjectIssuer,
      subjectOrigin,
      userEmail: email,
      userName: name,
      state: originalState,
      resource,
      // Consent and Federated Login Data
      selectedToolIds: selectedTools,
      selectedProviderIds: selectedProviders,
      skippedProviderIds: skippedProviders,
      consentEnabled: consentEnabled,
      federatedLoginUsed: isFederated,
      existingAuthorizationId: expandedAuthorizationId(existingGrant, vaultOwner),
      // Progressive/Incremental authorization: granted app-id set → minted as
      // the token's `authorized_apps` claim. Only set when incremental auth is
      // enabled (see handleIncrementalAuth); undefined otherwise (no claim).
      authorizedAppIds,
      // Checkpoint 3a — custom claims to embed (namespaced) in the access token.
      customClaims,
      clientAuthMethod: this.state.clientAuthMethod,
      grantTimes,
    });

    this.logger.info(
      `Authorization code created for user: ${userSub}${
        consentEnabled ? ` with ${selectedTools?.length || 0} selected tools` : ''
      }${isFederated ? ` (federated with ${selectedProviders?.length || 0} providers)` : ''}`,
    );
    this.state.set('authorizationCode', code);

    // Checkpoint 3b — persist authenticate() credentials into the per-session
    // credential vault, keyed by the SAME userSub baked into the minted token.
    // startSession() mints a fresh vaultId first so a reconnect starts EMPTY
    // (prior ciphertext becomes undecryptable). Best-effort: a vault failure
    // must not break the login (the code is already minted).
    if (credentials && credentials.length > 0) {
      const vault = localAuth.credentialVault;
      if (vault) {
        try {
          await vault.startSession(vaultOwner, credentials);
          this.logger.info(`Persisted ${credentials.length} credential(s) to the session vault`);
        } catch (err) {
          this.logger.error(
            `Failed to persist authenticate() credentials: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        this.logger.warn('authenticate() returned credentials but no credential vault is configured; ignoring');
      }
    }
  }

  /**
   * Who remembered consent belongs to: the subject, with its tenant (`auth.tenant`), and with the issuer that named it
   * unless that is the server's own. An own user has the issuer of the scope's sign-in on a server with several, whose
   * apps may share the token storage.
   */
  private rememberedUserOf(
    localAuth: LocalPrimaryAuth,
    user: UserInfo,
    pendingAuth: PendingAuthorizationRecord,
  ): UserStoreOwner {
    return rememberedConsentUser({
      sub: user.sub,
      subjectIssuer: localAuth.otherSubjectIssuer(user.subjectIssuer) ?? this.scope.signInIssuer,
      tenantId: signedInTenantOf(localAuth, this.rawInput.request, user, pendingAuth.scopes, {
        audience: pendingAuth.resource,
        consentMetadata: { customClaims: this.state.customClaims },
      }),
    });
  }

  /**
   * A sign-in that stores no credential still starts empty: it rotates the vault the subject has, if any.
   * False when the rotation failed, so the old vault could still serve the new session.
   */
  private async rotateExistingVault(localAuth: LocalPrimaryAuth, userSub: UserStoreOwner): Promise<boolean> {
    try {
      await localAuth.credentialVault?.startSession(userSub);
      return true;
    } catch (err) {
      this.logger.error(`Failed to rotate the session vault: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  @Stage('redirectToClient')
  async redirectToClient() {
    // Read from the non-throwing state proxy: redirectUri/authorizationCode are validated
    // explicitly below; originalState/targetAppId are optional and reading them off
    // `state.required` throws InvokeStateMissingKeyError when a client omits the OAuth
    // `state` param or it's a non-incremental login (same bug class as #466).
    const { redirectUri, authorizationCode, originalState, isIncremental, targetAppId } = this.state;

    // Validate required fields for redirect
    if (!redirectUri || !authorizationCode) {
      this.logger.error('Missing redirectUri or authorizationCode for redirect');
      this.respond(
        this.htmlPage(this.renderErrorPage('server_error', 'Failed to complete authorization. Please try again.'), 500),
      );
      return;
    }

    // Build the redirect URL with the authorization code
    const url = new URL(redirectUri);
    url.searchParams.set('code', authorizationCode);
    if (originalState) {
      url.searchParams.set('state', originalState);
    }
    // RFC 9207 issuer identification (MCP 2026-07-28, SEP-2468): name ourselves
    // on the authorization response so the client can detect an AS mix-up before
    // it redeems the code.
    const issuer = this.resolveIssuer(this.rawInput.request);
    if (issuer) url.searchParams.set('iss', issuer);

    // For incremental auth, include the app ID in the redirect
    // This allows the client to know which app was just authorized
    if (isIncremental && targetAppId) {
      url.searchParams.set('incremental', 'true');
      url.searchParams.set('app_id', targetAppId);
    }

    this.logger.info(
      `Redirecting to client: ${url.origin}${url.pathname}${
        isIncremental ? ` (incremental for app: ${requestTextForLog(targetAppId)})` : ''
      }`,
    );
    // The sign-in is over: remove its binding cookie, and name its user in the browser's sign-in cookie
    const { pendingAuthId, userSub, userQualified } = this.state;
    const request = this.rawInput.request;
    const cookiePath = signinCookiePath(this.resolveIssuer() ?? '', this.scope.fullPath);
    const localAuth = this.scope.auth as LocalPrimaryAuth;
    let redirect = httpRespond.redirect(url.toString());
    if (pendingAuthId) redirect = withCookie(redirect, clearedSigninBindingCookie(request, pendingAuthId, cookiePath));
    // An "authorize this app" grant never names its user in this browser's sign-in cookie
    if (userSub && localAuth.remembersSignedInBrowser && !isIncremental) {
      const owner = userQualified === undefined ? userSub : qualifiedUser(userSub, userQualified);
      const serverName = this.scope.metadata?.info?.name;
      redirect = withCookie(
        redirect,
        browserSigninCookie(request, owner, localAuth.signingSecret, cookiePath, serverName),
      );
    }
    this.respond(redirect);
  }

  /**
   * Reserved OAuth/flow control params that must never be treated as custom
   * login fields when collecting input for a custom `authenticate` verifier.
   */
  private static readonly RESERVED_LOGIN_PARAMS = new Set<string>([
    'pending_auth_id',
    'incremental',
    'app_id',
    'ticket',
    'federated',
    'providers',
    'tools',
    'consent_submitted',
    'csrf',
    'action',
    'app',
    'state',
    'code',
    'redirect_uri',
    'client_id',
    'response_type',
    'code_challenge',
    'code_challenge_method',
    'scope',
    'resource',
  ]);

  /**
   * Collect submitted login-field values (built-in `email`/`name` plus any
   * custom `login.fields`) from the GET query and a urlencoded POST body.
   * Reserved OAuth/flow control params are excluded so they cannot be forwarded
   * to the verifier as if they were login fields. Only string values are kept.
   */
  /**
   * Read a single param from the POSTed form body. The built-in sign-in and
   * consent forms POST here; the Node host hands the body over parsed, the fetch
   * handler as the raw urlencoded string. Multi-valued keys keep all values so
   * checkbox groups (`tools`, `providers`) survive.
   */
  private readBodyParam(request: { body?: unknown }, key: string): string | string[] | undefined {
    return textsOf(parseFormBody(request.body)[key]);
  }

  /** The texts of a param that may have several, from the query (GET) or the form body (POST). */
  private readValues(
    request: { query?: Record<string, unknown>; body?: unknown },
    key: string,
  ): string | string[] | undefined {
    return textsOf(request.query?.[key]) ?? this.readBodyParam(request, key);
  }

  /** A single-valued param from the query (GET) or the form body (POST). */
  private readParam(request: { query?: Record<string, unknown>; body?: unknown }, key: string): string | undefined {
    const fromQuery = request.query?.[key];
    const value = fromQuery !== undefined ? fromQuery : this.readBodyParam(request, key);
    if (typeof value === 'string') return value;
    return Array.isArray(value) && typeof value[0] === 'string' ? value[0] : undefined;
  }

  /**
   * Same-origin (CSRF) check for a state-changing login/consent submission.
   *
   * Returns true when the request carries an `Origin` or `Referer` header whose
   * host does NOT match the request's own host — the signature of a cross-site
   * login-CSRF/fixation. `Origin`/`Referer` are set by the browser and cannot
   * be forged by a malicious page, so this reliably distinguishes a legitimate
   * same-origin submission (the built-in form is served by THIS server) from a
   * cross-site one. Returns false (do NOT block) when neither header is present
   * or the request's own host cannot be determined — defense-in-depth, not a
   * hard gate, so header-stripped GET navigations and existing flows keep working.
   */
  private isCrossOriginSubmission(): boolean {
    const headers = (this.rawInput?.request?.headers ?? {}) as Record<string, string | string[] | undefined>;
    const first = (v: string | string[] | undefined): string | undefined =>
      Array.isArray(v) ? v[0] : typeof v === 'string' ? v : undefined;

    const source = first(headers['origin']) ?? first(headers['referer']);
    if (!source) return false; // no Origin/Referer to compare — don't block

    let sourceHost: string;
    try {
      sourceHost = new URL(source).host.toLowerCase();
    } catch {
      // A malformed Origin/Referer on a state-changing submission is suspicious.
      return true;
    }

    // Match against EITHER the direct Host or a proxy-forwarded host so the
    // check holds for direct exposure and behind a reverse proxy. The victim's
    // browser sets these on ITS OWN request, so an attacker cannot align them
    // with their cross-site Origin.
    const selfHosts = [first(headers['host']), first(headers['x-forwarded-host'])]
      .filter((h): h is string => !!h)
      .map((h) => h.toLowerCase());
    if (selfHosts.length === 0) return false; // can't determine self-origin — don't block

    return !selfHosts.includes(sourceHost);
  }

  private collectLoginFields(request: { query?: Record<string, unknown>; body?: unknown }): Record<string, string> {
    const fields: Record<string, string> = {};
    const absorb = (source: Record<string, unknown> | undefined) => {
      if (!source || typeof source !== 'object') return;
      for (const [key, value] of Object.entries(source)) {
        if (OauthCallbackFlow.RESERVED_LOGIN_PARAMS.has(key)) continue;
        if (typeof value === 'string') {
          fields[key] = value;
        } else if (Array.isArray(value) && typeof value[0] === 'string') {
          // Multi-valued field (e.g. duplicate query keys) — keep the first.
          fields[key] = value[0];
        }
      }
    };
    absorb(request.query as Record<string, unknown> | undefined);
    // The built-in forms POST their fields (a parsed object on the Node host,
    // a urlencoded string on the fetch handler).
    absorb(parseFormBody(request.body));
    return fields;
  }

  /**
   * Build the {@link AuthenticateContext} from the flow scope and invoke the
   * configured verifier. Verifier exceptions are caught and converted to a
   * generic failure so a throwing verifier never produces a 500.
   */
  private async runAuthenticate(
    authenticateFn: (
      input: { fields: Record<string, string> },
      ctx: AuthenticateContext,
    ) => Promise<AuthenticateResult>,
    fields: Record<string, string>,
    pendingAuth: { clientId: string; clientName?: string },
  ): Promise<AuthenticateResult> {
    const clientName = await resolveClientDisplayName(this.scope, pendingAuth);
    const ctx: AuthenticateContext = {
      get: <T>(token: unknown): T => this.get(token as Parameters<typeof this.get>[0]) as T,
      fetch: (input: RequestInfo | URL, init?: RequestInit) => this.contextFetch(input, init),
      logger: this.scope.logger.child('authenticate'),
      clientId: pendingAuth.clientId,
      clientName,
    };

    try {
      const result = await authenticateFn({ fields }, ctx);
      if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        this.logger.error('authenticate() returned a malformed result');
        return { ok: false, message: 'Authentication failed. Please try again.' };
      }
      return result;
    } catch (err) {
      // A throwing verifier must not crash the flow — reject cleanly and let the
      // user retry. The detailed error is logged server-side only.
      this.logger.error(`authenticate() threw: ${err instanceof Error ? err.message : String(err)}`);
      return { ok: false, message: 'Authentication failed. Please try again.' };
    }
  }

  /**
   * Outbound fetch handed to the verifier. Routes through the auth instance's
   * `fetch` when available (so tests / adapters can intercept it), else the
   * global fetch.
   */
  private contextFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const auth = this.scope.auth as { fetch?: (i: RequestInfo | URL, init?: RequestInit) => Promise<Response> };
    if (typeof auth?.fetch === 'function') {
      return auth.fetch(input, init);
    }
    return fetch(input, init);
  }

  /**
   * The subject of a login whose authenticate() returned no `sub`, from the login subject strategy.
   *
   * - `per-account`: hash the value of `login.subject.fromField`, as it was
   *   submitted, into a stable subject (same account → same `sub`). With
   *   `ignoreCase` its lower-case form.
   * - otherwise (`per-session` / unset), or a login without that value: undefined,
   *   and the caller makes a fresh subject for this login, never one another login shares.
   */
  private accountSubjectOf(login: LoginConfig | undefined, fields: Record<string, string>): string | undefined {
    const subject = login?.subject;
    if (subject?.strategy === 'per-account' && subject.fromField) {
      const seed = fields[subject.fromField];
      if (seed) return subjectOfValue(seed, { ignoreCase: subject.ignoreCase === true });
    }
    return undefined;
  }

  /**
   * The login page again after a failed authenticate(), surfacing the
   * verifier's message: the `auth.ui` page, or the built-in one where that has
   * none that builds. Submitted values are preserved on the built-in form so
   * the user does not have to re-enter everything. A sign-in that asks for a
   * CSRF token gets a page that carries it, which a `login.render` page can't.
   */
  private async loginRetryPage(
    pendingAuth: PendingAuthorizationRecord,
    login: LoginConfig | undefined,
    fields: Record<string, string>,
    error: string,
  ): Promise<ReturnType<typeof httpRespond.html>> {
    const customPage = await this.customLoginRetryPage(pendingAuth, error);
    if (customPage) return customPage;

    const callbackPath = `${oauthBasePath(this.scope)}/oauth/callback`;
    const ctx: LoginRenderContext = {
      clientId: pendingAuth.clientId,
      // The name the first page showed (#1505).
      clientName: await resolveClientDisplayName(this.scope, pendingAuth),
      scopes: pendingAuth.scopes ?? [],
      pendingAuthId: this.state.required.pendingAuthId,
      callbackPath,
      redirectUri: pendingAuth.redirectUri,
      clientListed: isListedClient(this.scope, pendingAuth.clientId),
      formTargets: formActionSources([pendingAuth.redirectUri]),
      fields: login?.fields ?? {},
      error,
    };
    const csrfToken = pendingAuth.authUiCsrf;
    // A `login.render` page is the app's own markup: no CSP is imposed on it.
    const isOwnMarkup = login?.render !== undefined && !csrfToken;
    const html = renderLocalLoginPage(login, ctx, fields, csrfToken);
    return httpRespond.html(html, 200, builtInAuthPageHeaders({ csp: isOwnMarkup ? false : 'inline' }));
  }

  /** The `auth.ui` login page with `error` in its state; undefined when the server has none that builds. */
  private async customLoginRetryPage(
    pendingAuth: PendingAuthorizationRecord,
    error: string,
  ): Promise<ReturnType<typeof httpRespond.html> | undefined> {
    const authUi: AuthUiRegistry | undefined = this.scope.authUi;
    if (!authUi?.hasSlot('login')) return undefined;

    const csrfToken = pendingAuth.authUiCsrf ?? authUi.mintCsrf(pendingAuth.id);
    const state = buildLoginState(
      {
        pendingAuthId: pendingAuth.id,
        submitUrl: `${oauthBasePath(this.scope)}/oauth/callback`,
        extraUrl: authUiExtraPath(this.scope.fullPath),
        csrfToken,
        addedItems: authUi.getAddedItems(pendingAuth.id),
      },
      {
        clientId: pendingAuth.clientId,
        clientName: await resolveClientDisplayName(this.scope, pendingAuth),
        scopes: pendingAuth.scopes ?? [],
        redirectUri: pendingAuth.redirectUri,
      },
    );
    const providerIds = pendingAuth.federatedLogin?.selectedProviderIds ?? [];
    const page = buildAuthUiPage({
      registry: authUi,
      slot: 'login',
      state: { ...state, error },
      fullPath: this.scope.fullPath,
      formTargets: [pendingAuth.redirectUri, ...providerAuthorizationEndpoints(this.scope, providerIds)],
    });
    if (!page) return undefined;

    await keepAuthUiCsrf((this.scope.auth as LocalPrimaryAuth).authorizationStore, pendingAuth, csrfToken);
    return httpRespond.html(page.html, 200, page.headers);
  }

  /**
   * Answer one page of the step-by-step provider picker (`incrementalAuth.showAllAppsAtOnce: false`).
   *
   * The submission must be a federated one carrying the pending authorization's CSRF token, from this origin.
   * The answer is recorded on the pending record (see {@link answerFederatedStep}); until the last step this
   * responds with the next step's page.
   *
   * @returns the providers the steps linked, once the last step is answered; undefined when it responded.
   */
  private async answerStepPage(pendingAuth: PendingAuthorizationRecord): Promise<string[] | undefined> {
    const { request } = this.rawInput;
    const refuse = (message: string) => {
      this.respond(this.htmlPage(this.renderErrorPage('invalid_request', message), 400));
      return undefined;
    };
    if (!this.state.isFederated) return refuse('Invalid provider selection');
    const submitted = this.state.csrf;
    if (!pendingAuth.authUiCsrf || !submitted || !timingSafeEqualStr(pendingAuth.authUiCsrf, submitted)) {
      this.logger.warn('Federated step submitted without its CSRF token');
      return refuse('Invalid or missing CSRF token');
    }
    if (this.isCrossOriginSubmission()) {
      this.logger.warn('Cross-origin federated step rejected (CSRF)');
      return refuse('Cross-origin request blocked');
    }

    const federatedConfig = (this.scope.auth?.options as { federatedAuth?: { minProviders?: number } } | undefined)
      ?.federatedAuth;
    const outcome = answerFederatedStep(
      pendingAuth,
      { step: this.readParam(request, FEDERATED_STEP_FIELD), action: this.readParam(request, 'action') },
      {
        requiredProviderIds: requiredProviderIds(this.scope.auth?.options, this.scope.apps.getApps()),
        minProviders: federatedConfig?.minProviders ?? 1,
      },
    );
    if (outcome.kind === 'refuse') {
      this.logger.warn(`Federated step refused: ${errorMessageForLog(outcome.message)}`);
      return refuse(outcome.message);
    }

    try {
      await (this.scope.auth as LocalPrimaryAuth).authorizationStore.updatePendingAuthorization(pendingAuth);
    } catch (err) {
      this.logger.error(`Failed to keep the federated step: ${err instanceof Error ? err.message : String(err)}`);
      this.respond(
        this.htmlPage(this.renderErrorPage('server_error', 'Failed to keep your answer. Please try again.'), 500),
      );
      return undefined;
    }
    if (outcome.kind === 'done') return outcome.selectedProviderIds;

    const clientName = await resolveClientDisplayName(this.scope, pendingAuth);
    this.respond(renderFederatedStep(this.scope, pendingAuth, { clientName }));
    return undefined;
  }

  /**
   * Render a custom `@AuthUi({ slot: 'consent' })` page when one is registered.
   *
   * Mints + persists the per-pending-auth CSRF token (reusing any token a prior
   * custom page already set on the record, so a consent re-render keeps the same
   * token), builds the consent {@link AuthFlowState} from the SAME tool
   * projection the built-in screen uses, SSRs the component, and responds with
   * the assembled page + CSP headers (its `form-action` allows the client's
   * `redirect_uri`, where the submission is redirected). Returns `true` when handled.
   */
  private async tryRenderCustomConsent(
    pendingAuth: { id: string; clientId: string; clientName?: string; redirectUri: string; authUiCsrf?: string },
    consentConfig: ConsentConfig | undefined,
  ): Promise<boolean> {
    const authUi: AuthUiRegistry | undefined = this.scope.authUi;
    if (!authUi || !authUi.hasSlot('consent')) return false;

    // Reuse the record's existing token (set by the authorize-time login page or
    // a prior consent render) so the in-flight pending id keeps one stable CSRF.
    let csrfToken = pendingAuth.authUiCsrf;
    if (!csrfToken) {
      csrfToken = authUi.mintCsrf(pendingAuth.id);
      // The callback CSRF gate only fires when the pending record carries an
      // `authUiCsrf` (see the gate earlier in this flow). If we can't persist
      // the freshly-minted token, that gate would be SKIPPED on the consent
      // submit — a fail-OPEN path. So fail CLOSED here rather than render a
      // consent page whose submit can't be CSRF-verified.
      try {
        const localAuth = this.scope.auth as LocalPrimaryAuth;
        const record = await localAuth.authorizationStore.getPendingAuthorization(pendingAuth.id);
        if (!record) {
          this.respond(
            this.htmlPage(
              this.renderErrorPage('invalid_request', 'Authorization request has expired. Please try again.'),
              400,
            ),
          );
          return true;
        }
        record.authUiCsrf = csrfToken;
        await localAuth.authorizationStore.updatePendingAuthorization(record);
      } catch (err) {
        this.logger.error(`Failed to persist auth-UI CSRF for consent: ${err instanceof Error ? err.message : err}`);
        this.respond(
          this.htmlPage(
            this.renderErrorPage('server_error', 'Failed to initialize consent securely. Please try again.'),
            500,
          ),
        );
        return true;
      }
    } else {
      // Keep the in-memory registry map in sync for the accumulator/verify path.
      authUi.mintCsrf(pendingAuth.id);
    }

    const { toolCards } = projectConsentTools(this.scope, consentConfig?.excludedTools);
    const tools: AuthTool[] = toolCards.map((c) => ({
      id: c.toolId,
      name: c.toolName,
      description: c.description,
      appId: c.appId,
      appName: c.appName,
      defaultSelected: consentConfig?.defaultSelectedTools?.includes(c.toolId),
    }));

    const state = buildConsentState(
      {
        pendingAuthId: pendingAuth.id,
        submitUrl: `${oauthBasePath(this.scope)}/oauth/callback`,
        extraUrl: authUiExtraPath(this.scope.fullPath),
        csrfToken,
        addedItems: authUi.getAddedItems(pendingAuth.id),
      },
      {
        clientId: pendingAuth.clientId,
        clientName: await resolveClientDisplayName(this.scope, pendingAuth),
        redirectUri: pendingAuth.redirectUri,
        tools,
      },
    );

    const page = buildAuthUiPage({
      registry: authUi,
      slot: 'consent',
      state,
      fullPath: this.scope.fullPath,
      formTargets: [pendingAuth.redirectUri],
    });
    if (!page) return false;

    this.respond(httpRespond.html(page.html, 200, page.headers));
    return true;
  }

  /**
   * Keep the sign-in this request verified on the pending record while the
   * consent screen is shown (#263), and give that screen a CSRF token.
   *
   * The consent form then needs only `pending_auth_id`, the token and the
   * chosen tools: no login field (a password included) is written into the page
   * or sent back through the browser. The sign-in is sealed with the server
   * secret because it may carry `authenticate()` credentials and the record may
   * live in a shared store. Fails closed: when the record can't be written the
   * consent screen is not shown.
   *
   * @returns false when it already responded with an error.
   */
  private async keepSignInForConsent(
    pendingAuth: PendingAuthorizationRecord,
    signIn: PendingLoginState | undefined,
  ): Promise<boolean> {
    const localAuth = this.scope.auth as LocalPrimaryAuth;
    try {
      if (signIn && !pendingAuth.verifiedLogin) {
        pendingAuth.verifiedLogin = sealPendingLogin(localAuth.secret, pendingAuth.id, signIn);
      }
      if (!pendingAuth.authUiCsrf) {
        // Mint through the auth-UI registry when there is one, so a custom
        // consent page and its extras endpoint see the same token.
        pendingAuth.authUiCsrf = this.scope.authUi?.mintCsrf(pendingAuth.id) ?? base64urlEncode(randomBytes(32));
      }
      await localAuth.authorizationStore.updatePendingAuthorization(pendingAuth);
      return true;
    } catch (err) {
      this.logger.error(`Failed to keep the sign-in for consent: ${err instanceof Error ? err.message : String(err)}`);
      this.respond(
        this.htmlPage(
          this.renderErrorPage('server_error', 'Failed to initialize consent securely. Please try again.'),
          500,
        ),
      );
      return false;
    }
  }

  /**
   * Render the tool-consent screen.
   *
   * The form POSTs back to `/oauth/callback` carrying `pending_auth_id`, the
   * CSRF token, `consent_submitted=1` and the chosen `tools=` checkboxes. It
   * carries no sign-in fields: {@link keepSignInForConsent} kept the verified
   * sign-in on the pending record, and the resubmit completes it from there.
   *
   * Honors the `auth.consent` flags: `groupByApp`, `showDescriptions`,
   * `customMessage`, `allowSelectAll`, `requireSelection`, `defaultSelectedTools`
   * (pre-checked), and `excludedTools` (filtered out of the offered set by
   * {@link projectConsentTools}). `error` re-renders the screen with a banner
   * (used for an empty `requireSelection` submit).
   */
  private async renderConsentScreen(
    pendingAuth: { id: string; clientId: string; clientName?: string; redirectUri: string; authUiCsrf?: string },
    consentConfig: ConsentConfig | undefined,
    /** Shown as "Signed in as"; never round-tripped. */
    identity: { email?: string; name?: string },
    error?: string,
    /**
     * When supplied (rememberConsent prefill on a new-tool re-prompt), these tool
     * ids are pre-checked INSTEAD of `consentConfig.defaultSelectedTools`, so the
     * user revisits their remembered selection and only has to decide about the
     * newly-added tool(s).
     */
    preSelectedTools?: string[],
  ): Promise<string> {
    const callbackPath = `${oauthBasePath(this.scope)}/oauth/callback`;

    // Derive the offered tool cards from the scope via the shared projection so
    // the screen, the validation set, and call-time enforcement agree (and
    // `excludedTools` are removed here too).
    const { toolCards } = projectConsentTools(this.scope, consentConfig?.excludedTools);

    return buildToolConsentPage({
      tools: toolCards,
      clientName: await resolveClientDisplayName(this.scope, pendingAuth),
      client: clientDetailsOf(this.scope, pendingAuth),
      pendingAuthId: pendingAuth.id,
      csrfToken: pendingAuth.authUiCsrf ?? '',
      callbackPath,
      userName: identity.name,
      userEmail: identity.email,
      groupByApp: consentConfig?.groupByApp ?? true,
      showDescriptions: consentConfig?.showDescriptions ?? true,
      customMessage: consentConfig?.customMessage,
      allowSelectAll: consentConfig?.allowSelectAll ?? true,
      requireSelection: consentConfig?.requireSelection ?? true,
      // A remembered selection (rememberConsent re-prompt) overrides the static
      // `defaultSelectedTools` pre-check so the user revisits exactly what they
      // previously consented to.
      defaultSelectedTools: preSelectedTools ?? consentConfig?.defaultSelectedTools,
      error,
    });
  }

  /** An HTML response with the built-in auth pages' security headers (#263). */
  private htmlPage(markup: string, status = 200): ReturnType<typeof httpRespond.html> {
    return httpRespond.html(markup, status, builtInAuthPageHeaders({ csp: 'inline' }));
  }

  /**
   * Generate a stable user sub from email
   * In production, this would be the user's ID from the database
   */
  private generateUserSub(email: string): string {
    return subjectOfValue(email, { ignoreCase: true });
  }

  /**
   * Render an error page
   */
  private renderErrorPage(error: string, description: string): string {
    // Escape user-provided content to prevent XSS attacks
    const safeError = escapeHtml(error);
    const safeDescription = escapeHtml(description);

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
    <h1>Authorization Error</h1>
    <p><span class="error-code">${safeError}</span></p>
    <p>${safeDescription}</p>
    <a href="javascript:history.back()" class="retry-link">← Go Back</a>
  </div>
</body>
</html>`;
  }
}

/** Constant-time string compare to avoid timing oracles on the CSRF token. */
function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export { OauthCallbackFlow };
