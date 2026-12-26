/**
 * UserInfo Endpoint — GET /oauth/userinfo
 *
 * Who calls: a client holding a FrontMCP-issued access token.
 *
 * When: after obtaining an access token via /oauth/token, to resolve the
 * authenticated user's claims (OIDC userinfo-style).
 *
 * Purpose: verify the access token's signature + lifetime via the
 * auth instance's {@link LocalPrimaryAuth.verifyGatewayToken} and return the
 * user claims (`sub`, plus `email`/`name`/`picture` when present, and `email_verified: false` when the token says so)
 * as JSON.
 * Returns 401 when the Authorization header is missing or the token fails
 * verification, or is bound to a key the request does not prove (`auth.dpop`).
 *
 * This endpoint backs the `userinfo_endpoint` advertised by the
 * oauth-authorization-server discovery document in orchestrated/local mode.
 */
import 'reflect-metadata';

import { buildDpopChallenge, type TokenBindingRefusal } from '@frontmcp/auth';
import { internalZ as z } from '@frontmcp/lazy-zod';

import {
  enforceGlobalRateLimit,
  enforceIpFilter,
  Flow,
  FlowBase,
  getRequestBaseUrl,
  httpInputSchema,
  HttpJsonSchema,
  httpRespond,
  StageHookOf,
  type FlowPlan,
  type FlowRunOptions,
} from '../../common';
import { revokedTokenDescription } from '../../common/utils/workload-owner.utils';
import { dpopAlgorithmsOf, dpopOptionsOf, presentedTokenOf, tokenBindingRefusal } from '../dpop-binding';
import type { LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

const inputSchema = httpInputSchema;

const stateSchema = z.object({
  token: z.string().optional(),
  tokenScheme: z.enum(['bearer', 'dpop']).optional(),
  dpopHeader: z.string().optional(),
  baseUrl: z.string().min(1),
});

const outputSchema = HttpJsonSchema;

const plan = {
  pre: ['checkIpFilter', 'acquireQuota', 'parseInput'],
  execute: ['verifyAndRespond'],
} as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    'oauth:userinfo': FlowRunOptions<
      OauthUserInfoFlow,
      typeof plan,
      typeof inputSchema,
      typeof outputSchema,
      typeof stateSchema
    >;
  }
}

const name = 'oauth:userinfo' as const;
const Stage = StageHookOf(name);

@Flow({
  name,
  plan,
  inputSchema,
  outputSchema,
  access: 'public',
  middleware: {
    method: 'GET',
    path: '/oauth/userinfo',
  },
})
export default class OauthUserInfoFlow extends FlowBase<typeof name> {
  private logger = this.scope.logger.child('OauthUserInfoFlow');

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
    const baseUrl = getRequestBaseUrl(request, this.scope.entryPath);
    this.state.set({ ...presentedTokenOf(request), baseUrl });
  }

  @Stage('verifyAndRespond')
  async verifyAndRespond() {
    // `token` is optional (may be absent); only `baseUrl` is guaranteed present.
    const { token, tokenScheme, dpopHeader } = this.state;
    const { baseUrl } = this.state.required;

    // No access token → 401 (RFC 6750).
    if (!token) return this.refuseToken('Missing bearer token');

    // Verify the signature + lifetime using the auth instance's own keys
    // (`signKey`, else JWT_SECRET), and that this server issued
    // it for a request like this one (`iss`, #269).
    const { request } = this.rawInput;
    const localAuth = this.scope.auth as LocalPrimaryAuth;
    const issuer = (localAuth as Partial<LocalPrimaryAuth>).acceptedIssuersFor?.(request);
    const result = await localAuth.verifyGatewayToken(token, baseUrl, undefined, issuer);
    if (!result.ok) return this.refuseToken(result.error ?? 'Token verification failed');

    const payload = result.payload ?? {};
    if (!(await this.isTokenLive(payload))) return this.refuseToken(revokedTokenDescription(payload));

    const sub = (payload['sub'] as string | undefined) ?? result.sub;
    if (!sub) return this.refuseToken('Token has no subject');

    const refusal = await tokenBindingRefusal(this.scope, request, { token, tokenScheme, dpopHeader }, payload);
    if (refusal) return this.refuse(refusal);

    // Standard OIDC userinfo claims — only emit optional claims when present.
    const body: Record<string, unknown> = { sub };
    if (typeof payload['email'] === 'string') {
      body['email'] = payload['email'];
      // This server marks an unverified email in its own tokens, and says nothing about a verified one
      const verified = payload['email_verified'];
      if (verified === false || verified === 'false') body['email_verified'] = false;
    }
    if (typeof payload['name'] === 'string') body['name'] = payload['name'];
    if (typeof payload['picture'] === 'string') body['picture'] = payload['picture'];

    this.respond(httpRespond.json(body));
  }

  private refuseToken(description: string): void {
    this.refuse({ error: 'invalid_token', description });
  }

  /** A 401 whose challenge names the scheme to use: on a server with `auth.dpop`, `DPoP` too (RFC 9449 §7.1). */
  private refuse(refusal: TokenBindingRefusal): void {
    const { error, description } = refusal;
    this.logger.warn(`userinfo: ${description}, returning 401`);
    const dpop = dpopOptionsOf(this.scope.auth?.options);
    const challenge =
      error === 'invalid_dpop_proof'
        ? buildDpopChallenge({ algorithms: refusal.algorithms, error, errorDescription: description })
        : [
            'Bearer error="invalid_token"',
            ...(dpop ? [buildDpopChallenge({ algorithms: dpopAlgorithmsOf(dpop) })] : []),
          ].join(', ');
    this.respond(
      httpRespond.unauthorized({
        headers: { 'WWW-Authenticate': challenge },
        body: { error, error_description: description },
      }),
    );
  }

  /** The token of an assertion grant answers only while its entry is live, as at session verification. */
  private async isTokenLive(claims: Record<string, unknown>): Promise<boolean> {
    const auth = this.scope.auth as Partial<LocalPrimaryAuth> | undefined;
    return auth?.isIssuedTokenLive ? auth.isIssuedTokenLive(claims) : true;
  }
}

export { OauthUserInfoFlow };
