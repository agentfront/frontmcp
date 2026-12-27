/**
 * Dynamic Client Registration — POST /oauth/register
 *
 * Who calls: Developers/automation.
 *
 * Purpose: Let clients register programmatically (redirect URIs, grant types, etc.).
 *
 * Control surface (#462): the LOCAL Authorization Server's DCR is governed by
 * the declarative `auth.dcr` block. When `dcr` is omitted the historical
 * behavior is preserved exactly — registration is enabled in development and
 * disabled in production (via `isProduction()`), with no allowlist and no
 * initial access token. When configured, this flow enforces:
 *   - `dcr.enabled === false` → 404 (behave as if the endpoint does not exist)
 *   - `dcr.initialAccessToken` → require `Authorization: Bearer <token>` (401)
 *   - `dcr.allowedClientIds` → registration is refused: a minted id is never on it (400)
 *   - `dcr.allowedRedirectUris` → reject unlisted redirect_uris (400)
 * Client metadata that fails validation is answered as RFC 7591 §3.2.2 says, once the caller is
 * allowed to register: 400 `invalid_redirect_uri` for a redirect URI that is not a URL or is longer
 * than 2048 characters, 400 `invalid_client_metadata` for anything else (`redirect_uris` missing,
 * empty or longer than 10, a `client_name` over 256 or `scope` over 1024 characters, an unknown
 * value). Metadata fields the server does not know are dropped.
 * Registered clients are stored on the per-instance {@link DcrClientRegistry}
 * (LocalPrimaryAuth), so the authorize/token flows can validate them, and in a
 * Redis or SQLite `tokenStorage` too, so a restart or another instance on it
 * knows them (#1478). A `Did('registerClient')` hook reads the accepted
 * registration from `ctx.state.registered`.
 */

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

import { clientRegistrationSchema, isLoopbackRedirectUri, type RegisteredClient } from '@frontmcp/auth';
import { safeParseInput, internalZ as z, type ZodError } from '@frontmcp/lazy-zod';
import { base64urlEncode, parseBearerToken, randomBytes, randomUUID } from '@frontmcp/utils';

import {
  enforceGlobalRateLimit,
  enforceIpFilter,
  Flow,
  FlowBase,
  httpInputSchema,
  HttpJsonSchema,
  httpRespond,
  NO_STORE_HEADERS,
  StageHookOf,
  type FlowPlan,
  type FlowRunOptions,
} from '../../common';
import { type LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

const inputSchema = httpInputSchema;
const outputSchema = HttpJsonSchema;

const registrationRequestSchema = clientRegistrationSchema;

const stateSchema = z.object({
  body: registrationRequestSchema,
  /** Whether DCR is active (explicit `dcr.enabled` or the dev/prod default). */
  dcrEnabled: z.boolean(),
  /** The registration the server accepted, set by `registerClient`: a confidential client's `client_secret` included. */
  registered: z.custom<RegisteredClient>().optional(),
});

const plan = {
  pre: ['checkIpFilter', 'acquireQuota', 'checkRegistrationRate', 'parseInput', 'validateInput'],
  execute: ['registerClient', 'respondRegistration'],
  post: ['validateOutput'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'oauth:register': FlowRunOptions<
      OauthRegisterFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'oauth:register' as const;
const Stage = StageHookOf(name);

/** The RFC 7591 §3.2.2 error for client metadata that failed validation, naming each field and its problem. */
function registrationValidationError(error: ZodError): { error: string; error_description: string } {
  const redirectUriRefused = error.issues.some((issue) => issue.path[0] === 'redirect_uris' && issue.path.length > 1);
  const problems = error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`);
  return {
    error: redirectUriRefused ? 'invalid_redirect_uri' : 'invalid_client_metadata',
    error_description: problems.join('; '),
  };
}

/** Read the `Authorization: Bearer <token>` header, if present. */
function extractBearer(headers: Record<string, string> | undefined): string | undefined {
  const raw = headers?.['authorization'] ?? headers?.['Authorization'];
  return typeof raw === 'string' ? parseBearerToken(raw) : undefined;
}

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
  middleware: {
    method: 'POST',
    path: '/oauth/register',
    // Registrations carry the client's credentials (`client_secret`), so no response is cached
    responseHeaders: NO_STORE_HEADERS,
  },
})
export default class OauthRegisterFlow extends FlowBase<typeof name> {
  private registered?: RegisteredClient;
  /** Why the request's client metadata failed validation; answered once the caller is allowed to register. */
  private invalidMetadata?: ZodError;

  /** The local AS primary auth, which owns the DCR client registry (#462). */
  private get localAuth(): LocalPrimaryAuth {
    return this.scope.auth as LocalPrimaryAuth;
  }

  @Stage('checkIpFilter')
  async checkIpFilter() {
    enforceIpFilter(this.scope, this.tryGetContext()?.metadata.clientIp);
  }

  @Stage('acquireQuota')
  async acquireQuota() {
    await enforceGlobalRateLimit(this.scope, this.tryGetContext());
  }

  /** `dcr.rateLimit`: registrations per client IP, before any other check. */
  @Stage('checkRegistrationRate')
  async checkRegistrationRate() {
    const result = await this.localAuth.checkDcrRegistrationRate?.(this.tryGetContext()?.metadata.clientIp);
    if (!result || result.allowed) return;
    const retryAfter = Math.ceil((result.retryAfterMs ?? result.resetMs) / 1000);
    this.respond(
      httpRespond.json(
        { error: 'too_many_requests', error_description: 'Too many client registrations; retry later.' },
        { status: 429, headers: { 'Retry-After': String(Math.max(retryAfter, 1)) } },
      ),
    );
  }

  @Stage('parseInput')
  async parseInput() {
    // DCR activation: honor an explicit `dcr.enabled`, else the historical
    // dev/prod guard. Centralized on LocalPrimaryAuth so the register flow and
    // the AS-metadata flow agree.
    const dcrEnabled = this.localAuth.isDcrEnabled?.() ?? true;

    const { request } = this.rawInput;
    const parsed = safeParseInput(registrationRequestSchema, request.body || {});
    this.invalidMetadata = parsed.error;
    this.state.set(parsed.success ? { body: parsed.data, dcrEnabled } : { dcrEnabled });
  }

  @Stage('validateInput')
  async validateInput() {
    const { request } = this.rawInput;
    const registry = this.localAuth.dcrClientRegistry;

    // (1) Disabled — behave like the endpoint does not exist.
    if (!this.state.dcrEnabled) {
      this.respond(
        httpRespond.json(
          {
            error: 'access_denied',
            error_description: 'Dynamic Client Registration is disabled.',
          },
          { status: 404 },
        ),
      );
      return;
    }

    // (2) Initial Access Token (RFC 7591 §3) — when configured, require a
    // matching Authorization: Bearer header.
    if (registry?.requiresInitialAccessToken?.()) {
      const presented = extractBearer(request.headers as Record<string, string> | undefined);
      if (!registry.verifyInitialAccessToken(presented)) {
        this.respond(
          httpRespond.json(
            {
              error: 'invalid_token',
              error_description: 'A valid initial access token is required to register a client.',
            },
            { status: 401 },
          ),
        );
        return;
      }
    }

    if (this.invalidMetadata) {
      this.respond(httpRespond.json(registrationValidationError(this.invalidMetadata), { status: 400 }));
      return;
    }

    const { redirect_uris, token_endpoint_auth_method, grant_types, response_types } = this.state.required.body;

    // Keep only supported combinations for the local server.
    if (!response_types.includes('code')) {
      this.respond(
        httpRespond.json(
          {
            error: 'invalid_client_metadata',
            error_description: 'Only response_types=["code"] is supported.',
          },
          { status: 400 },
        ),
      );
      return;
    }

    if (!grant_types.includes('authorization_code')) {
      this.respond(
        httpRespond.json(
          {
            error: 'invalid_client_metadata',
            error_description: 'grant_types must include "authorization_code".',
          },
          { status: 400 },
        ),
      );
      return;
    }

    // Confidential-client auth methods are limited to what the local AS supports.
    if (
      token_endpoint_auth_method !== 'none' &&
      token_endpoint_auth_method !== 'client_secret_post' &&
      token_endpoint_auth_method !== 'client_secret_basic'
    ) {
      this.respond(
        httpRespond.json(
          {
            error: 'invalid_client_metadata',
            error_description: 'This server only supports "none", "client_secret_post", or "client_secret_basic".',
          },
          { status: 400 },
        ),
      );
      return;
    }

    // (3) redirect_uri allowlist. When `dcr.allowedRedirectUris` is configured,
    // every requested redirect_uri must match it. Otherwise keep the historical
    // localhost-style guard so the default dev behavior is unchanged.
    if (registry?.hasRedirectAllowlist?.()) {
      const bad = redirect_uris.find((u) => !registry.isRedirectUriAllowed(u));
      if (bad) {
        this.respond(
          httpRespond.json(
            {
              error: 'invalid_redirect_uri',
              error_description: `redirect_uri "${bad}" is not in the configured allowlist.`,
            },
            { status: 400 },
          ),
        );
        return;
      }
    } else {
      const bad = redirect_uris.find((u) => !isLoopbackRedirectUri(u));
      if (bad) {
        this.respond(
          httpRespond.json(
            {
              error: 'invalid_redirect_uri',
              error_description: `Registration allows only loopback redirect_uris (localhost, 127.0.0.0/8, ::1) without an allowlist; got ${bad}`,
            },
            { status: 400 },
          ),
        );
        return;
      }
    }

    // (4) client_id allowlist sanity. DCR mints a server-side client_id, so we
    // cannot honor a client-supplied id, but if an allowlist is configured a
    // freshly-minted random id can never satisfy it, with or without
    // `dcr.clients` — surface that as a clear error rather than issuing an
    // unusable client.
    if (registry?.hasClientIdAllowlist?.()) {
      this.respond(
        httpRespond.json(
          {
            error: 'access_denied',
            error_description:
              'Client-id allowlist is enforced; register clients declaratively via auth.dcr.clients instead of DCR.',
          },
          { status: 400 },
        ),
      );
      return;
    }
  }

  @Stage('registerClient')
  async registerClient() {
    const now = Math.floor(Date.now() / 1000);
    const { token_endpoint_auth_method, grant_types, response_types, redirect_uris, client_name, scope } =
      this.state.required.body;

    const client_id = randomUUID();
    let client_secret: string | undefined;

    if (token_endpoint_auth_method === 'client_secret_post' || token_endpoint_auth_method === 'client_secret_basic') {
      client_secret = base64urlEncode(randomBytes(24));
    }

    this.registered = {
      client_id,
      client_secret,
      token_endpoint_auth_method,
      grant_types,
      response_types,
      redirect_uris,
      client_name,
      scope,
      created_at: now,
      dev: true,
    };

    // Refused at the dynamic-client cap (in memory, or this hour in the token storage) when nothing makes way
    const registry = this.localAuth.dcrClientRegistry;
    const accepted = registry.register(this.registered) && (await registry.persist(this.registered));
    if (!accepted) {
      this.registered = undefined;
      this.scopeLogger.warn('OAuth register: dynamic client capacity reached — rejecting registration');
      this.respond(
        httpRespond.json(
          {
            error: 'temporarily_unavailable',
            error_description: 'Client registration capacity reached; please try again later.',
          },
          { status: 503 },
        ),
      );
      return;
    }
    this.state.set('registered', this.registered);
  }

  @Stage('respondRegistration')
  async respondRegistration() {
    const c = this.registered;
    if (!c) {
      this.respond(
        httpRespond.json({ error: 'server_error', error_description: 'Client registration failed.' }, { status: 500 }),
      );
      return;
    }
    // Minimal RFC 7591-ish response
    // (intentionally omitting registration_access_token/registration_client_uri for simplicity)
    this.respond(
      httpRespond.json(
        {
          client_id: c.client_id,
          ...(c.client_secret ? { client_secret: c.client_secret } : {}),
          client_id_issued_at: c.created_at,
          client_secret_expires_at: 0, // 0 = does not expire
          token_endpoint_auth_method: c.token_endpoint_auth_method,
          grant_types: c.grant_types,
          response_types: c.response_types,
          redirect_uris: c.redirect_uris,
          ...(c.client_name ? { client_name: c.client_name } : {}),
          ...(c.scope ? { scope: c.scope } : {}),
          // Echo the negotiated client type so the client can confirm which
          // redirect-URI rules the server applied.
          application_type: this.state.required.body.application_type,
        },
        { status: 201 },
      ),
    );
  }

  @Stage('validateOutput')
  async validateOutput() {
    // no-op; httpRespond.json enforces shape
  }
}

export { OauthRegisterFlow };
