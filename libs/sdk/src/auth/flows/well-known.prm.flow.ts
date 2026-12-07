// auth/flows/well-known.prm.flow.ts
import 'reflect-metadata';

import { resourceScopesFor, type ResourceScopeOptions, type TransparentAuthOptions } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';

import {
  computeResource,
  enforceGlobalRateLimit,
  enforceIpFilter,
  Flow,
  FlowBase,
  getRequestBaseUrl,
  httpInputSchema,
  HttpJsonSchema,
  makeWellKnownPaths,
  normalizeEntryPrefix,
  StageHookOf,
  type FlowPlan,
  type FlowRunOptions,
  type ScopeEntry,
  type ServerRequest,
} from '../../common';
import { FlowInputMissingError } from '../../errors/sdk.errors';
import { dpopAlgorithmsOf, dpopOptionsOf } from '../dpop-binding';
import { transparentTokenAudiences } from '../transparent-audience';

const inputSchema = httpInputSchema;

const stateSchema = z.object({
  resource: z.string().min(1),
  baseUrl: z.string().min(1),
  // The authorization server to name: the issuer this server names for the request (#629). None in
  // public and static mode, which have no authorization server.
  authorizationServer: z.string().min(1).optional(),
  scopesSupported: z.array(z.string()),
  // What a transparent server's `auth.resourceMetadata` publishes for its clients (#1360).
  clientId: z.string().min(1).optional(),
  audience: z.string().min(1).optional(),
  isOrchestrated: z.boolean(),
});

const outputSchema = HttpJsonSchema.extend({
  body: z
    .object({
      resource: z.string().min(1),
      authorization_servers: z.array(z.string().min(1)).min(1).optional(),
      scopes_supported: z.array(z.string()).optional(),
      bearer_methods_supported: z.array(z.string()).default(['header']),
      client_id: z.string().min(1).optional(),
      audience: z.string().min(1).optional(),
    })
    .passthrough(),
});

const plan = {
  pre: ['checkIpFilter', 'acquireQuota', 'parseInput'],
  execute: ['collectData'],
  post: ['validateOutput'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'well-known.oauth-protected-resource': FlowRunOptions<
      WellKnownPrmFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'well-known.oauth-protected-resource' as const;
const Stage = StageHookOf(name);

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
  middleware: {
    method: 'GET',
  },
})
export default class WellKnownPrmFlow extends FlowBase<typeof name> {
  static canActivate(request: ServerRequest, scope: ScopeEntry) {
    return makeWellKnownPaths('oauth-protected-resource', scope.entryPath, scope.routeBase).has(request.path);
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
    const scope = this.scope;
    if (!request) throw new FlowInputMissingError('request', 'well-known:prm');

    const resource = computeResource(request, scope.entryPath, scope.routeBase);
    const baseUrl = getRequestBaseUrl(request, scope.entryPath);
    const authOptions = (scope.auth?.options ?? scope.metadata.auth) as
      | (ResourceScopeOptions & { provider?: string })
      | undefined;
    // Transparent mode issues no tokens: the provider is its authorization server (RFC 8414 §3.3).
    const transparentProvider = authOptions?.mode === 'transparent' ? authOptions.provider : undefined;
    // A server that issues its own tokens names the issuer it names everywhere else for this
    // request (`LocalPrimaryAuth.issuerFor`, #629): its authorization server metadata, the RFC 9207
    // `iss` of its authorization responses and its tokens' `iss` all say the same.
    const authorizationServer =
      transparentProvider ??
      (scope.auth as { issuerFor?: (request: ServerRequest) => string } | undefined)?.issuerFor?.(request) ??
      baseUrl;
    // Advertise the scopes a client can actually be given here, by mode (#262, #629): `allowedScopes`
    // in local and remote mode, `anonymousScopes` in public mode, the static credential's `scopes`,
    // transparent mode's `requiredScopes` and upstream `scopes`.
    // Outside local and remote mode, the scopes entries' `authProviders` declare are advertised too, so
    // clients know to request them.
    const granted = resourceScopesFor(authOptions);
    const orchestrated = authOptions?.mode === 'local' || authOptions?.mode === 'remote';
    const hasAuthorizationServer = authOptions?.mode !== 'public' && authOptions?.mode !== 'static';
    const scopesSupported = orchestrated ? granted : [...new Set([...granted, ...scope.getAllSupportedScopes()])];
    const signIn =
      authOptions?.mode === 'transparent'
        ? transparentSignInDetails(authOptions as TransparentAuthOptions, request, scope)
        : undefined;
    this.state.set(
      stateSchema.parse({
        resource,
        baseUrl,
        authorizationServer: hasAuthorizationServer ? authorizationServer : undefined,
        scopesSupported,
        ...signIn,
        isOrchestrated: false, //scope.orchestrated,// TODO: fix
      }),
    );
  }

  @Stage('collectData') async collectData() {
    const { resource, scopesSupported, isOrchestrated } = this.state.required;
    const { authorizationServer, clientId, audience } = this.state;
    // RFC 9728 §2: `scopes_supported` and `authorization_servers` are optional; a server that names no
    // scopes, or has no authorization server (public and static mode), leaves them out.
    const scopes = scopesSupported.length > 0 ? { scopes_supported: scopesSupported } : {};
    const authorizationServers = authorizationServer ? { authorization_servers: [authorizationServer] } : {};
    const dpop = dpopOptionsOf(this.scope.auth?.options);
    // SEP-1932: the algorithms a DPoP proof may use, and whether bearer tokens are refused
    const dpopMetadata = dpop
      ? {
          dpop_signing_alg_values_supported: [...dpopAlgorithmsOf(dpop)],
          ...(dpop.required ? { dpop_bound_access_tokens_required: true } : {}),
        }
      : {};

    if (isOrchestrated) {
      this.respond({
        kind: 'json',
        contentType: 'application/json; charset=utf-8',
        status: 200,
        // Never cache: the body embeds the request-derived origin, so a shared
        // cache keyed only on (Host, path) could otherwise serve a poisoned
        // `authorization_servers` value to another client (OAuth mix-up).
        headers: { 'cache-control': 'no-store' },
        body: {
          resource,
          ...authorizationServers,
          ...scopes,
          bearer_methods_supported: ['header'],
          ...dpopMetadata,
        },
      });
      return;
    }
    // Derive the authorization server from the request base (Host/X-Forwarded-*)
    // rather than the static boot-time issuer (#467). Behind a proxy or tunnel
    // the boot-time issuer (e.g. http://localhost:PORT) does not match the URL
    // the client actually reached, which breaks discovery. The request-derived
    // base mirrors the resource URL the same flow already advertises.
    // Transparent scope
    const signIn = { ...(clientId ? { client_id: clientId } : {}), ...(audience ? { audience } : {}) };
    this.respond({
      kind: 'json',
      status: 200,
      contentType: 'application/json; charset=utf-8',
      headers: { 'cache-control': 'no-store' },
      body: {
        resource,
        ...authorizationServers,
        ...scopes,
        bearer_methods_supported: ['header'],
        ...dpopMetadata,
        ...signIn,
      },
    });
  }
}

/**
 * The `client_id` and `audience` a transparent server publishes when `auth.resourceMetadata` asks (#1360): `true`
 * publishes `auth.clientId`, and the first audience the token check accepts for this request that is not empty.
 */
function transparentSignInDetails(
  options: TransparentAuthOptions,
  request: ServerRequest,
  scope: ScopeEntry,
): { clientId?: string; audience?: string } {
  const { clientId, audience } = options.resourceMetadata ?? {};
  const requestBaseUrl = getRequestBaseUrl(request, normalizeEntryPrefix(scope.entryPath));
  return {
    clientId: (clientId === true ? options.clientId : clientId) || undefined,
    audience:
      audience === true
        ? transparentTokenAudiences(options, requestBaseUrl, scope).find((value) => value.length > 0)
        : audience,
  };
}

/** By name too, for the loader of its deferred registration (well-known-flows.ts). */
export { WellKnownPrmFlow };
