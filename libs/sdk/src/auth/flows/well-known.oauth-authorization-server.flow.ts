// auth/flows/well-known.oauth-authorization-server.flow.ts
import 'reflect-metadata';

import {
  advertisedScopes,
  assertionGrantProfileUrns,
  CLIENT_ASSERTION_SIGNING_ALGORITHMS,
  ID_JAG_PROFILE,
  JWT_BEARER_GRANT_TYPE,
  WAG_PROFILE,
  type AssertionGrantProfile,
} from '@frontmcp/auth';
import { trimSlash } from '@frontmcp/auth/schemas';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { isProduction } from '@frontmcp/utils';

import {
  enforceGlobalRateLimit,
  enforceIpFilter,
  Flow,
  FlowBase,
  getRequestBaseUrl,
  httpInputSchema,
  HttpRedirectSchema,
  httpRespond,
  HttpTextSchema,
  isLocalMode,
  isOrchestratedMode,
  isRemoteMode,
  isTransparentMode,
  normalizeEntryPrefix,
  StageHookOf,
  type FlowPlan,
  type FlowRunOptions,
  type ScopeEntry,
  type ServerRequest,
} from '../../common';
import { FlowInputMissingError } from '../../errors/sdk.errors';
import { addressPathEndsWith, oauthBasePath } from '../../flows/flow.http-path';
import { dpopAlgorithmsOf, dpopOptionsOf } from '../dpop-binding';
import { asksForAuthorizationServer } from './well-known-flows';

/**
 * Resolve whether the local-AS Dynamic Client Registration endpoint is active
 * (#462), so AS metadata only advertises `registration_endpoint` when DCR is
 * actually mounted. Honors an explicit `auth.dcr.enabled`; otherwise falls back
 * to the historical guard (on in development, off in production). `local` and
 * `remote` mode carry `dcr`; every other mode keeps the dev/prod default.
 */
function resolveDcrEnabled(auth: unknown): boolean {
  if (auth && (isLocalMode(auth as never) || isRemoteMode(auth as never))) {
    const dcr = (auth as { dcr?: { enabled?: boolean } }).dcr;
    if (dcr && typeof dcr.enabled === 'boolean') {
      return dcr.enabled;
    }
  }
  return !isProduction();
}

/** Whether the token endpoint takes the `client_credentials` grant, and whether a client of it signs assertions. */
function resolveClientCredentials(auth: unknown): { enabled: boolean; keyClients: boolean } {
  if (!auth || !isLocalMode(auth as never)) return { enabled: false, keyClients: false };
  const local = auth as {
    clientCredentials?: boolean;
    dcr?: { clients?: Array<{ tokenEndpointAuthMethod?: string }> };
  };
  const enabled = local.clientCredentials === true;
  const keyClients = (local.dcr?.clients ?? []).some((client) => client.tokenEndpointAuthMethod === 'private_key_jwt');
  return { enabled, keyClients: enabled && keyClients };
}

const grantTypeSchema = z.enum(['authorization_code', 'refresh_token', 'client_credentials', JWT_BEARER_GRANT_TYPE]);

const inputSchema = httpInputSchema;

const tokenEndpointAuthMethodSchema = z.enum(['none', 'client_secret_basic', 'client_secret_post', 'private_key_jwt']);

// ===== Result =====
const AuthServerMetadataSchema = z.object({
  kind: z.literal('json'),
  status: z.literal(200),
  contentType: z.literal('application/json; charset=utf-8'),
  // Response headers (e.g. `Cache-Control: no-store`). This flow uses a custom
  // output schema rather than `HttpJsonSchema`, so `headers` must be declared
  // explicitly for the renderer to emit it.
  headers: z.record(z.string(), z.string()).optional(),
  body: z
    .object({
      issuer: z.string().min(1),
      authorization_endpoint: z.string().min(1),
      token_endpoint: z.string().min(1),
      userinfo_endpoint: z.string().min(1).optional(),
      jwks_uri: z.string().min(1),
      registration_endpoint: z.string().min(1).optional(),
      token_endpoint_auth_methods_supported: z.array(tokenEndpointAuthMethodSchema).optional(),
      token_endpoint_auth_signing_alg_values_supported: z.array(z.string()).optional(),
      response_types_supported: z.array(z.enum(['code'])).default(['code']),
      grant_types_supported: z.array(grantTypeSchema).default(['authorization_code', 'refresh_token']),
      scopes_supported: z.array(z.string()).default(['openid', 'profile', 'email']),
      code_challenge_methods_supported: z.array(z.enum(['S256'])).default(['S256']),
    })
    .passthrough(),
});

export const outputSchema = z.union([AuthServerMetadataSchema, HttpRedirectSchema, HttpTextSchema]);

// The grant profiles the token endpoint redeems
const REDEEMED_GRANT_PROFILES: ReadonlySet<AssertionGrantProfile> = new Set<AssertionGrantProfile>(['id-jag', 'wag']);

export const wellKnownAsStateSchema = z.object({
  baseUrl: z.string().min(1), // baseUrl + entryPrefix (unsuffixed)
  // The issuer this server names in answer to the request (`LocalPrimaryAuth.issuerFor`, #629): the
  // one on its authorization responses and tokens. Without it, `baseUrl`.
  issuer: z.string().min(1).optional(),
  // Root origin (proto://host WITHOUT the entryPath prefix). The OAuth
  // endpoints (/oauth/authorize, /oauth/token, /oauth/register, …) are
  // registered at literal root paths by their flows, NOT under entryPath, so
  // they must be advertised relative to this root rather than `baseUrl`
  // (which carries the entryPath) — see #467. An app's own scope adds its path.
  oauthBaseUrl: z.string().min(1),
  scopesSupported: z.array(z.string()).default(['openid', 'profile', 'email']),
  // What the token endpoint accepts: public clients, registered clients' secrets, and CIMD clients' assertions
  tokenEndpointAuthMethods: z
    .array(tokenEndpointAuthMethodSchema)
    .default(['none', 'client_secret_basic', 'client_secret_post']),
  grantTypes: z.array(grantTypeSchema).default(['authorization_code', 'refresh_token']),
  dcrEnabled: z.boolean().default(true),
  // The grant profiles of the JWT authorization grants the token endpoint redeems (`auth.assertionGrants`)
  grantProfiles: z.array(z.string()).default([]),
  isOrchestrated: z.boolean(),
  // CIMD support
  cimdEnabled: z.boolean().default(true),
});

const wellKnownAsPlan = {
  pre: ['checkIpFilter', 'acquireQuota', 'parseInput'],
  execute: ['collectData'],
} as const satisfies FlowPlan<string>;

type WellKnownAsPlan = typeof wellKnownAsPlan;
type WellKnownAsFlowOptions = FlowRunOptions<
  WellKnownAsFlow,
  WellKnownAsPlan,
  typeof inputSchema,
  typeof outputSchema,
  typeof wellKnownAsStateSchema
>;

declare global {
  interface ExtendFlows {
    'well-known.oauth-authorization-server': WellKnownAsFlowOptions;
  }
}

const name = 'well-known.oauth-authorization-server' as const;
const Stage = StageHookOf(name);

@Flow({
  name,
  plan: wellKnownAsPlan,
  inputSchema,
  outputSchema,
  access: 'public',
  middleware: {
    method: 'GET',
  },
})
export default class WellKnownAsFlow extends FlowBase<typeof name> {
  static canActivate(request: ServerRequest, scope: ScopeEntry) {
    return asksForAuthorizationServer(request, scope);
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
    if (!request) throw new FlowInputMissingError('request', 'well-known:oauth-authorization-server');

    const { metadata } = this.scope;
    const baseUrl = getRequestBaseUrl(request, this.scope.entryPath);
    // The issuer every entry point names for this request (#629): the RFC 9207 `iss` of the
    // authorization responses and the `iss` of the tokens have to match what discovery says.
    const issuer = (this.scope.auth as { issuerFor?: (request: ServerRequest) => string } | undefined)?.issuerFor?.(
      request,
    );
    // Root origin (no entryPath) — OAuth endpoints are mounted at root, an app's own scope's under its path.
    const oauthBaseUrl = getRequestBaseUrl(request, oauthBasePath(this.scope));

    // Check if CIMD is enabled (default true if auth is orchestrated)
    let cimdEnabled = true;
    if (metadata.auth && isOrchestratedMode(metadata.auth)) {
      cimdEnabled = metadata.auth.cimd?.enabled ?? true;
    }

    const clientCredentials = resolveClientCredentials(metadata.auth);
    const assertionGrants =
      metadata.auth && isOrchestratedMode(metadata.auth) ? metadata.auth.assertionGrants : undefined;
    // Advertised only where the token endpoint redeems them: the address rule of the token request
    const grantAuth = this.scope.auth as
      { assertionGrantAudienceFor?: (request: ServerRequest) => string | undefined } | undefined;
    const redeemsHere = grantAuth?.assertionGrantAudienceFor?.(request) !== undefined;
    const redeemedEntries = assertionGrants?.issuers.filter((entry) => REDEEMED_GRANT_PROFILES.has(entry.profile));
    // The registry enables WAG with no static wag entry
    const registryProfile = assertionGrants?.registry ? [{ profile: WAG_PROFILE, issuer: '' }] : [];
    // `resolveIssuer` enables ID-JAGs with no configured entry
    const resolvedProfile = assertionGrants?.resolveIssuer ? [{ profile: ID_JAG_PROFILE, issuer: '' }] : [];
    const grantProfiles = redeemsHere
      ? assertionGrantProfileUrns([...(redeemedEntries ?? []), ...registryProfile, ...resolvedProfile])
      : [];

    this.state.set(
      wellKnownAsStateSchema.parse({
        baseUrl,
        issuer,
        oauthBaseUrl,
        // The scopes this server grants (`allowedScopes`, #262): the literal
        // entries; a `*` glob names no scope a client could ask for.
        scopesSupported:
          metadata.auth && isOrchestratedMode(metadata.auth) ? advertisedScopes(metadata.auth.allowedScopes) : [],
        tokenEndpointAuthMethods:
          cimdEnabled || clientCredentials.keyClients
            ? ['none', 'client_secret_basic', 'client_secret_post', 'private_key_jwt']
            : ['none', 'client_secret_basic', 'client_secret_post'],
        grantTypes: [
          'authorization_code',
          'refresh_token',
          ...(clientCredentials.enabled ? (['client_credentials'] as const) : []),
          ...(grantProfiles.length > 0 ? [JWT_BEARER_GRANT_TYPE] : []),
        ],
        grantProfiles,
        // #462 — advertise registration_endpoint only when local-AS DCR is
        // actually active (explicit auth.dcr.enabled, else dev/prod default).
        dcrEnabled: resolveDcrEnabled(metadata.auth),
        isOrchestrated: metadata.auth ? isOrchestratedMode(metadata.auth) : false,
        cimdEnabled,
      }),
    );
  }

  @Stage('collectData')
  async collectData() {
    const { issuer } = this.state;
    const {
      baseUrl,
      oauthBaseUrl,
      scopesSupported,
      tokenEndpointAuthMethods,
      grantTypes,
      dcrEnabled,
      grantProfiles,
      isOrchestrated,
      cimdEnabled,
    } = this.state.required;
    // Orchestrated => gateway is the AS
    if (isOrchestrated) {
      // RFC 9449 §5.1: the token endpoint binds tokens to a DPoP key with `auth.dpop`
      const dpop = dpopOptionsOf(this.scope.auth?.options);
      const baseIssuer = issuer ?? baseUrl;
      const { fullPath } = this.scope;
      const entryPath = normalizeEntryPrefix(this.scope.entryPath);
      const pathInIssuer = [fullPath, entryPath].find((path) => path && addressPathEndsWith(baseIssuer, path)) ?? '';
      const keysBaseUrl = `${baseIssuer}${fullPath.slice(pathInIssuer.length)}`;
      // OAuth endpoints live at the ROOT origin (oauthBaseUrl), not under the
      // entryPath-carrying issuer base — their flows register literal
      // `/oauth/*` paths at root (#467). jwks.json is under the scope's own path, which
      // `local.issuer` can leave out.
      this.respond({
        kind: 'json',
        contentType: 'application/json; charset=utf-8',
        status: 200,
        // Never cache: the advertised endpoints are derived from the request
        // origin, so a shared cache could serve a poisoned authorization/token
        // endpoint to another client (OAuth mix-up).
        headers: { 'cache-control': 'no-store' },
        body: {
          issuer: baseIssuer,
          authorization_endpoint: `${oauthBaseUrl}/oauth/authorize`,
          token_endpoint: `${oauthBaseUrl}/oauth/token`,
          userinfo_endpoint: `${oauthBaseUrl}/oauth/userinfo`,
          jwks_uri: `${keysBaseUrl}/.well-known/jwks.json`,
          // #462 — only advertise registration when DCR is active. When it is
          // disabled, omitting the endpoint signals "no DCR" to clients.
          // Dynamic Client Registration is DEPRECATED as of MCP 2026-07-28 in
          // favour of Client ID Metadata Documents (PR #2858). It stays
          // advertised for authorization servers and clients that have not
          // adopted CIMD yet; new clients should prefer CIMD.
          ...(dcrEnabled ? { registration_endpoint: `${oauthBaseUrl}/oauth/register` } : {}),
          token_endpoint_auth_methods_supported: tokenEndpointAuthMethods,
          ...(tokenEndpointAuthMethods.includes('private_key_jwt')
            ? { token_endpoint_auth_signing_alg_values_supported: CLIENT_ASSERTION_SIGNING_ALGORITHMS }
            : {}),
          response_types_supported: ['code'],
          grant_types_supported: grantTypes,
          ...(grantProfiles.length > 0 ? { authorization_grant_profiles_supported: grantProfiles } : {}),
          ...(dpop ? { dpop_signing_alg_values_supported: [...dpopAlgorithmsOf(dpop)] } : {}),
          scopes_supported: scopesSupported,
          code_challenge_methods_supported: ['S256'],
          // Every authorization response, error responses included, carries `iss` (RFC 9207 §2, §3).
          authorization_response_iss_parameter_supported: true,
          // CIMD support advertisement per draft-ietf-oauth-client-id-metadata-document-00
          client_id_metadata_document_supported: cimdEnabled,
        },
      });
      return;
    }
    // Only a transparent server has an authorization server, its provider's. A public or static server
    // has none to describe or point at.
    const authOptions = this.scope.auth?.options;
    if (!authOptions || !isTransparentMode(authOptions)) {
      this.respond(httpRespond.notFound());
      return;
    }
    this.respond(httpRespond.redirect(`${trimSlash(this.scope.auth.issuer)}/.well-known/oauth-authorization-server`));
  }
}

/** By name too, for the loader of its deferred registration (well-known-flows.ts). */
export { WellKnownAsFlow };
