/**
 * UserInfo Endpoint — GET /oauth/userinfo
 *
 * Who calls: a client holding a FrontMCP-issued access token.
 *
 * When: after obtaining an access token via /oauth/token, to resolve the
 * authenticated user's claims (OIDC userinfo-style).
 *
 * Purpose: verify the Bearer token's signature + lifetime via the
 * auth instance's {@link LocalPrimaryAuth.verifyGatewayToken} and return the
 * user claims (`sub`, plus `email`/`name`/`picture` when present, and `email_verified: false` when the token says so)
 * as JSON.
 * Returns 401 when the Authorization header is missing or the token fails
 * verification.
 *
 * This endpoint backs the `userinfo_endpoint` advertised by the
 * oauth-authorization-server discovery document in orchestrated/local mode.
 */
import 'reflect-metadata';

import { extractBearerToken, isUnverifiedEmail } from '@frontmcp/auth';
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
import { WORKLOAD_TOKEN_REVOKED } from '../../common/utils/workload-owner.utils';
import type { LocalPrimaryAuth } from '../instances/instance.local-primary-auth';

const inputSchema = httpInputSchema;

const stateSchema = z.object({
  token: z.string().optional(),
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
    const authorizationHeader = (request.headers?.['authorization'] as string | undefined) ?? undefined;
    const token = extractBearerToken(authorizationHeader);
    const baseUrl = getRequestBaseUrl(request, this.scope.entryPath);
    this.state.set({ token, baseUrl });
  }

  @Stage('verifyAndRespond')
  async verifyAndRespond() {
    // `token` is optional (may be absent); only `baseUrl` is guaranteed present.
    const { token } = this.state;
    const { baseUrl } = this.state.required;

    // No Bearer token → 401 (RFC 6750).
    if (!token) {
      this.logger.warn('userinfo: missing bearer token, returning 401');
      this.respond(
        httpRespond.unauthorized({
          headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
          body: { error: 'invalid_token', error_description: 'Missing bearer token' },
        }),
      );
      return;
    }

    // Verify the signature + lifetime using the auth instance's own keys
    // (`signKey`, else JWT_SECRET), and that this server issued
    // it for a request like this one (`iss`, #269).
    const localAuth = this.scope.auth as LocalPrimaryAuth;
    const issuer = (localAuth as Partial<LocalPrimaryAuth>).acceptedIssuersFor?.(this.rawInput.request);
    const result = await localAuth.verifyGatewayToken(token, baseUrl, undefined, issuer);

    if (!result.ok) {
      this.logger.warn('userinfo: token verification failed', { error: result.error });
      this.respond(
        httpRespond.unauthorized({
          headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
          body: { error: 'invalid_token', error_description: result.error ?? 'Token verification failed' },
        }),
      );
      return;
    }

    const payload = result.payload ?? {};
    if (!(await this.isTokenLive(payload))) {
      this.logger.warn('userinfo: the workload entry of a WAG token is disabled or removed, returning 401');
      this.respond(
        httpRespond.unauthorized({
          headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
          body: { error: 'invalid_token', error_description: WORKLOAD_TOKEN_REVOKED },
        }),
      );
      return;
    }

    const sub = (payload['sub'] as string | undefined) ?? result.sub;
    if (!sub) {
      this.logger.warn('userinfo: verified token has no subject, returning 401');
      this.respond(
        httpRespond.unauthorized({
          headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
          body: { error: 'invalid_token', error_description: 'Token has no subject' },
        }),
      );
      return;
    }

    // Standard OIDC userinfo claims — only emit optional claims when present.
    const body: Record<string, unknown> = { sub };
    if (typeof payload['email'] === 'string') {
      body['email'] = payload['email'];
      if (isUnverifiedEmail(payload)) body['email_verified'] = false;
    }
    if (typeof payload['name'] === 'string') body['name'] = payload['name'];
    if (typeof payload['picture'] === 'string') body['picture'] = payload['picture'];

    this.respond(httpRespond.json(body));
  }

  /** A WAG token answers only while its entry is live, as at session verification. */
  private async isTokenLive(claims: Record<string, unknown>): Promise<boolean> {
    const auth = this.scope.auth as Partial<LocalPrimaryAuth> | undefined;
    return auth?.isIssuedTokenLive ? auth.isIssuedTokenLive(claims) : true;
  }
}

export { OauthUserInfoFlow };
