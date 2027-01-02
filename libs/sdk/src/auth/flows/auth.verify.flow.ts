// auth/flows/auth.verify.flow.ts

import {
  Flow,
  FlowBase,
  getRequestBaseUrl,
  httpRequestInputSchema,
  normalizeEntryPrefix,
  normalizeScopeBase,
  StageHookOf,
  type AuthMode,
  type FlowPlan,
  type FlowRunOptions,
} from '../../common';

import 'reflect-metadata';

import type { JSONWebKeySet } from 'jose';

import {
  authUserSchema,
  buildInsufficientScopeHeader,
  buildInvalidTokenHeader,
  buildPrmUrl,
  buildUnauthorizedHeader,
  deriveAuthorizationId,
  deriveTypedUser,
  extractBearerToken,
  isJwt,
  JwksService,
  llmSafeAuthContextSchema,
  OrchestratedAuthorization,
  PublicAuthorization,
  TransparentAuthorization,
  validateAudience,
  type Authorization,
  type OrchestratedProviderState,
  type ProviderVerifyRef,
  type OrchestratedTokenStore as TokenStore,
  type TransparentVerifiedPayload,
  type VerifyResult,
} from '@frontmcp/auth';
import { scopesFromClaims } from '@frontmcp/auth/schemas';
import { internalZ as z } from '@frontmcp/lazy-zod';

import { refusedTokenDescription } from '../../common/utils/workload-owner.utils';
import { errorMessageForLog } from '../../logger/request-text';
import { LocalPrimaryAuth } from '../instances/instance.local-primary-auth';
import { transparentTokenAudiences, type TransparentAudienceOptions } from '../transparent-audience';

// Input schema
const inputSchema = httpRequestInputSchema;

// State schema for the flow
const stateSchema = z.object({
  baseUrl: z.string().min(1),
  authorizationHeader: z.string().optional(),
  token: z.string().optional(),
  sessionIdHeader: z.string().optional(),
  prmUrl: z.string(),
  wwwAuthenticateHeader: z.string(),
  authMode: z.enum(['public', 'transparent', 'orchestrated']).optional(),
  jwtPayload: z.object({}).passthrough().optional(),
  user: authUserSchema.optional(),
});

// Output schemas
const UnauthorizedSchema = z
  .object({
    kind: z.literal('unauthorized'),
    wwwAuthenticateHeader: z.string().describe('WWW-Authenticate header per RFC 9728'),
    reason: z.string().optional().describe('Human-readable reason for rejection'),
  })
  .describe('401 Unauthorized response');

const AuthorizedSchema = z
  .object({
    kind: z.literal('authorized'),
    authorization: z.custom<Authorization>().describe('Authorization object'),
    llmContext: llmSafeAuthContextSchema.optional().describe('LLM-safe context (no tokens)'),
  })
  .describe('Authorized response with Authorization object');

const ForbiddenSchema = z
  .object({
    kind: z.literal('forbidden'),
    wwwAuthenticateHeader: z.string().describe('WWW-Authenticate header with insufficient_scope error'),
    reason: z.string().optional().describe('Human-readable reason for rejection'),
  })
  .describe('403 Forbidden — token valid but insufficient scope');

export const authVerifyOutputSchema = z.union([UnauthorizedSchema, AuthorizedSchema, ForbiddenSchema]);

export type AuthVerifyOutput = z.infer<typeof authVerifyOutputSchema>;

// Flow plan
const plan = {
  pre: [
    'parseInput',
    'determineAuthMode',
    'handlePublicMode',
    'handleAnonymousFallback',
    'requireAuthorizationHeader',
    'verifyToken',
  ],
  execute: ['buildAuthorization'],
} as const satisfies FlowPlan<string>;

// Declare flow types
declare global {
  interface ExtendFlows {
    'auth:verify': FlowRunOptions<
      AuthVerifyFlow,
      typeof plan,
      typeof inputSchema,
      typeof authVerifyOutputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'auth:verify' as const;
const Stage = StageHookOf(name);

/**
 * Auth Verify Flow
 *
 * New authorization verification flow that supports the three auth modes:
 * - public: Auto-generate anonymous authorization
 * - transparent: Pass-through OAuth tokens from upstream provider
 * - orchestrated: Local auth server with secure token storage
 *
 * This flow creates Authorization objects instead of legacy Session objects.
 */
@Flow({
  name,
  plan,
  inputSchema,
  outputSchema: authVerifyOutputSchema,
  access: 'public',
})
export default class AuthVerifyFlow extends FlowBase<typeof name> {
  private logger = this.scope.logger.child('AuthVerifyFlow');

  /**
   * Parse request headers and build WWW-Authenticate header
   */
  @Stage('parseInput')
  async parseInput() {
    const { request } = this.rawInput;
    const entryPath = normalizeEntryPrefix(this.scope.entryPath);
    const routeBase = normalizeScopeBase(this.scope.routeBase);
    const baseUrl = getRequestBaseUrl(request, entryPath);

    // Extract headers
    const authorizationHeader = (request.headers?.['authorization'] as string | undefined) ?? undefined;
    const sessionIdQuery: unknown = request.query['sessionId'];
    const sessionIdHeader =
      (request.headers?.['mcp-session-id'] as string | undefined) ??
      (typeof sessionIdQuery === 'string' ? sessionIdQuery : undefined);

    // Build PRM URL and WWW-Authenticate header
    const prmUrl = buildPrmUrl(baseUrl, entryPath, routeBase);
    const wwwAuthenticateHeader = buildUnauthorizedHeader(prmUrl);

    const token = extractBearerToken(authorizationHeader);

    this.state.set({
      baseUrl,
      authorizationHeader,
      token,
      sessionIdHeader,
      prmUrl,
      wwwAuthenticateHeader,
    });
  }

  /**
   * Determine which auth mode to use based on scope configuration
   */
  @Stage('determineAuthMode')
  async determineAuthMode() {
    const authOptions = this.scope.auth?.options;

    // Determine auth mode from options
    let authMode: AuthMode = 'public'; // default

    if (authOptions && 'mode' in authOptions) {
      authMode = authOptions.mode as AuthMode;
    }

    this.logger.debug(`Auth mode determined: ${authMode}`);
    this.state.set('authMode', authMode);
  }

  /**
   * Handle public mode - create anonymous authorization without requiring a token
   */
  @Stage('handlePublicMode', {
    filter: ({ state }) => state.authMode === 'public' && !state.token,
  })
  async handlePublicMode() {
    const authOptions = this.scope.auth?.options as Record<string, unknown> | undefined;

    // Create anonymous authorization
    const publicAccess = authOptions?.['publicAccess'] as Record<string, unknown> | undefined;
    const authorization = PublicAuthorization.create({
      scopes: (authOptions?.['anonymousScopes'] as string[] | undefined) ?? ['anonymous'],
      ttlMs: this.parseTtl(authOptions?.['sessionTtl'] as string | number | undefined),
      issuer: (authOptions?.['issuer'] as string | undefined) ?? this.state.required.baseUrl,
      allowedTools: (publicAccess?.['tools'] as string[] | 'all' | undefined) ?? 'all',
      allowedPrompts: (publicAccess?.['prompts'] as string[] | 'all' | undefined) ?? 'all',
    });

    this.logger.verbose(`Created anonymous authorization: ${authorization.id}`);

    this.respond({
      kind: 'authorized',
      authorization,
    });
  }

  /**
   * Handle transparent mode with allowAnonymous when no token is provided
   * Uses the same TTL and issuer configuration as handlePublicMode for consistency
   */
  @Stage('handleAnonymousFallback', {
    filter: ({ state, scope }) => {
      if (state.authMode !== 'transparent' || state.token) return false;
      const authOptions = scope.auth?.options as Record<string, unknown> | undefined;
      return authOptions?.['allowAnonymous'] === true;
    },
  })
  async handleAnonymousFallback() {
    const authOptions = this.scope.auth?.options as Record<string, unknown> | undefined;

    // Create anonymous authorization for transparent mode with allowAnonymous
    // Use same TTL and issuer logic as handlePublicMode for consistency
    const publicAccess = authOptions?.['publicAccess'] as Record<string, unknown> | undefined;
    const authorization = PublicAuthorization.create({
      scopes: (authOptions?.['anonymousScopes'] as string[] | undefined) ?? ['anonymous'],
      ttlMs: this.parseTtl(authOptions?.['sessionTtl'] as string | number | undefined),
      issuer: (authOptions?.['issuer'] as string | undefined) ?? this.state.required.baseUrl,
      allowedTools: (publicAccess?.['tools'] as string[] | 'all' | undefined) ?? 'all',
      allowedPrompts: (publicAccess?.['prompts'] as string[] | 'all' | undefined) ?? 'all',
    });

    this.logger.verbose(`Created anonymous authorization (allowAnonymous fallback): ${authorization.id}`);

    this.respond({
      kind: 'authorized',
      authorization,
    });
  }

  /**
   * Require authorization header for non-public modes (unless allowAnonymous is set)
   */
  @Stage('requireAuthorizationHeader', {
    filter: ({ state, scope }) => {
      if (state.authMode === 'public') return false;
      if (state.authorizationHeader) return false;
      // Check if allowAnonymous is enabled (already handled by handleAnonymousFallback)
      const authOptions = scope.auth?.options as Record<string, unknown> | undefined;
      if (state.authMode === 'transparent' && authOptions?.['allowAnonymous'] === true) return false;
      return true;
    },
  })
  async requireAuthorizationHeader() {
    this.logger.warn('No authorization header provided');
    this.respond({
      kind: 'unauthorized',
      wwwAuthenticateHeader: this.state.required.wwwAuthenticateHeader,
      reason: 'No authorization header provided',
    });
  }

  /**
   * Verify the JWT token
   */
  @Stage('verifyToken', {
    filter: ({ state }) => !!state.token,
  })
  async verifyToken() {
    const jwks = this.get(JwksService);
    const token = this.state.required.token;
    const authMode = this.state.required.authMode;
    const { baseUrl, prmUrl } = this.state.required;

    // Non-JWT tokens are not supported
    if (!isJwt(token)) {
      this.logger.warn('Token is not a JWT');
      this.respond({
        kind: 'unauthorized',
        wwwAuthenticateHeader: buildInvalidTokenHeader(prmUrl, 'Token is not a valid JWT'),
        reason: 'Token is not a valid JWT',
      });
      return;
    }

    // Verify based on auth mode
    let verifyResult: VerifyResult;

    if (authMode === 'orchestrated') {
      // Orchestrated (gateway) mode — verify the token's signature +
      // expiration via the auth instance's own keys (`signKey`, else JWT_SECRET)
      // in LocalPrimaryAuth.verifyGatewayToken.
      const auth = this.scope.auth;
      if (!auth) {
        this.logger.warn('No auth instance available for orchestrated verification');
        this.respond({
          kind: 'unauthorized',
          wwwAuthenticateHeader: buildInvalidTokenHeader(prmUrl, 'Server misconfiguration'),
          reason: 'No auth instance available',
        });
        return;
      }
      const issuer = auth instanceof LocalPrimaryAuth ? auth.acceptedIssuersFor(this.rawInput.request) : undefined;
      verifyResult = await auth.verifyGatewayToken(token, baseUrl, undefined, issuer);
      const claims = verifyResult.payload ?? {};
      const state = verifyResult.ok ? await (auth as Partial<LocalPrimaryAuth>).issuedTokenState?.(claims) : undefined;
      if (state !== undefined && state !== 'live') {
        const description = refusedTokenDescription(claims, state);
        this.logger.warn(description);
        this.respond({
          kind: 'unauthorized',
          wwwAuthenticateHeader: buildInvalidTokenHeader(prmUrl, description),
          reason: description,
        });
        return;
      }
    } else {
      // Transparent: verify against upstream provider
      const authOptions = this.scope.auth?.options as Record<string, unknown> | undefined;
      const issuerUrl = this.scope.auth?.issuer;
      if (!issuerUrl) {
        this.logger.warn('No issuer URL configured for transparent mode');
        this.respond({
          kind: 'unauthorized',
          wwwAuthenticateHeader: buildInvalidTokenHeader(prmUrl, 'Server misconfiguration'),
          reason: 'No issuer URL configured',
        });
        return;
      }
      const providerRefs: ProviderVerifyRef[] = [
        {
          id: (authOptions?.['id'] as string | undefined) ?? 'default',
          issuerUrl,
          jwks: authOptions?.['jwks'] as JSONWebKeySet | undefined,
          jwksUri: authOptions?.['jwksUri'] as string | undefined,
        },
      ];
      verifyResult = await jwks.verifyTransparentToken(token, providerRefs);
    }

    if (!verifyResult.ok) {
      this.logger.warn(`Token verification failed: ${errorMessageForLog(verifyResult.error)}`);
      this.respond({
        kind: 'unauthorized',
        wwwAuthenticateHeader: buildInvalidTokenHeader(prmUrl, verifyResult.error),
        reason: verifyResult.error ?? 'Token verification failed',
      });
      return;
    }

    // Validate audience
    const authOptionsForAudience = this.scope.auth?.options as Record<string, unknown> | undefined;
    const expectedAudienceArray = transparentTokenAudiences(
      authOptionsForAudience as TransparentAudienceOptions,
      baseUrl,
      this.scope,
    );

    const audResult = validateAudience(verifyResult.payload?.['aud'] as string | string[] | undefined, {
      expectedAudiences: expectedAudienceArray,
      allowNoAudience: true, // Some tokens may not have audience
    });

    if (!audResult.valid) {
      this.logger.warn(`Audience validation failed: ${errorMessageForLog(audResult.error)}`);
      this.respond({
        kind: 'unauthorized',
        wwwAuthenticateHeader: buildInvalidTokenHeader(prmUrl, audResult.error),
        reason: audResult.error,
      });
      return;
    }

    // Check required scopes
    const requiredScopes = (authOptionsForAudience?.['requiredScopes'] as string[] | undefined) ?? [];
    if (requiredScopes.length > 0) {
      const tokenScopes = scopesFromClaims(verifyResult.payload);
      const hasAllScopes = requiredScopes.every((s: string) => tokenScopes.includes(s));

      if (!hasAllScopes) {
        this.logger.warn(`Insufficient scopes. Required: ${requiredScopes.join(', ')}`);
        this.respond({
          kind: 'forbidden',
          wwwAuthenticateHeader: buildInsufficientScopeHeader(prmUrl, requiredScopes),
          reason: `Missing required scopes: ${requiredScopes.join(', ')}`,
        });
        return;
      }
    }

    // Store verified payload and user
    const user = deriveTypedUser(verifyResult.payload ?? {});
    this.state.set({
      jwtPayload: verifyResult.payload,
      user,
    });
  }

  /**
   * Build the Authorization object based on auth mode
   */
  @Stage('buildAuthorization')
  async buildAuthorization() {
    const { token, jwtPayload, user, authMode, baseUrl } = this.state.required;

    if (!user) {
      this.respond({
        kind: 'unauthorized',
        wwwAuthenticateHeader: this.state.required.wwwAuthenticateHeader,
        reason: 'Failed to derive user from token',
      });
      return;
    }

    let authorization: Authorization;

    if (authMode === 'transparent') {
      // Transparent mode: pass-through token
      const authOptions = this.scope.auth?.options as Record<string, unknown> | undefined;
      // jwtPayload has been verified and should contain sub from the upstream token
      const payload = jwtPayload as TransparentVerifiedPayload;
      authorization = TransparentAuthorization.fromVerifiedToken({
        token,
        payload,
        providerId: this.scope.auth?.id ?? 'default',
        providerName: authOptions?.['name'] as string | undefined,
      });
    } else if (authMode === 'orchestrated') {
      // Orchestrated mode: local auth server
      // Get the token store from LocalPrimaryAuth for secure token retrieval
      let tokenStore: TokenStore | undefined;
      if (this.scope.auth instanceof LocalPrimaryAuth) {
        tokenStore = this.scope.auth.orchestratedTokenStore;
      }

      // Extract provider authorization from JWT claims (federated login)
      const federatedClaims = jwtPayload?.['federated'] as
        { selectedProviders?: string[]; skippedProviders?: string[] } | undefined;
      const consentClaims = jwtPayload?.['consent'] as { selectedTools?: string[] } | undefined;
      let providerStates: Record<string, OrchestratedProviderState> | undefined;
      let providerIdsFromStore: string[] | undefined;

      if (tokenStore) {
        try {
          const authorizationId = deriveAuthorizationId(token);
          providerIdsFromStore = await tokenStore.getProviderIds(authorizationId);
          providerStates = Object.fromEntries(
            providerIdsFromStore.map((providerId) => [
              providerId,
              {
                id: providerId,
              },
            ]),
          );
        } catch (error) {
          this.logger.warn(`Failed to load provider tokens from store: ${error}`);
        }
      }

      authorization = OrchestratedAuthorization.create({
        token,
        user: {
          sub: user.sub ?? 'unknown',
          name: user.name,
          email: user.email,
          picture: user.picture,
        },
        scopes: scopesFromClaims(jwtPayload),
        claims: jwtPayload,
        expiresAt: jwtPayload?.['exp'] ? (jwtPayload['exp'] as number) * 1000 : undefined,
        primaryProviderId: this.scope.auth?.id ?? 'default',
        tokenStore,
        // Populate authorized tools from consent claims if available
        authorizedToolIds: consentClaims?.selectedTools,
        // Populate authorized providers from federated claims if available
        authorizedProviderIds: providerIdsFromStore?.length ? providerIdsFromStore : federatedClaims?.selectedProviders,
        providers: providerStates,
      });
    } else {
      // Public mode with token (authenticated public)
      authorization = PublicAuthorization.create({
        scopes: scopesFromClaims(jwtPayload),
        ttlMs: jwtPayload?.['exp'] ? (jwtPayload['exp'] as number) * 1000 - Date.now() : 3600000,
        issuer: baseUrl,
      });
    }

    this.logger.verbose(`Authorization created: ${authorization.id} (mode: ${authMode})`);

    this.respond({
      kind: 'authorized',
      authorization,
    });
  }

  /**
   * Parse TTL from string or number
   */
  private parseTtl(ttl?: string | number): number {
    if (!ttl) return 3600000; // 1 hour default

    if (typeof ttl === 'number') return ttl * 1000; // Assume seconds

    // Parse duration string (e.g., '1h', '30m', '1d')
    const match = ttl.match(/^(\d+)(s|m|h|d)$/);
    if (!match) return 3600000;

    const [, value, unit] = match;
    const num = parseInt(value, 10);

    switch (unit) {
      case 's':
        return num * 1000;
      case 'm':
        return num * 60 * 1000;
      case 'h':
        return num * 60 * 60 * 1000;
      case 'd':
        return num * 24 * 60 * 60 * 1000;
      default:
        return 3600000;
    }
  }

  /**
   * Parse scopes from JWT claim
   */
}
