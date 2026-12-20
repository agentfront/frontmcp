/**
 * SessionVerifyFlow reads the caller's tenant from a verified token as `auth.tenant` says (#1630), and the auth info
 * of a request carries it. Without `auth.tenant` the authorization is the same as before.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { JwksService, type TenantResolver } from '@frontmcp/auth';

import { createMockHttpRequest, createMockScopeEntry, runFlowStages } from '../../../__test-utils__';
import { httpRequestInputSchema, type FlowMetadata } from '../../../common';
import { authInfoFromAuthorization } from '../../../common/utils/auth-info.utils';
import SessionVerifyFlow, { sessionVerifyOutputSchema } from '../session.verify.flow';

const ISSUER = 'https://idp.example';
const HOST = 'mcp.example';

function createMetadata(): FlowMetadata<'session:verify'> {
  return {
    name: 'session:verify',
    plan: { pre: ['parseInput', 'verifyIfJwt'], execute: [] },
    inputSchema: httpRequestInputSchema,
    outputSchema: sessionVerifyOutputSchema,
    access: 'authorized',
  } as unknown as FlowMetadata<'session:verify'>;
}

describe('SessionVerifyFlow — auth.tenant (#1630)', () => {
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  let providerJwks: { keys: JWK[] };

  beforeAll(async () => {
    const keyPair = await generateKeyPair('RS256');
    privateKey = keyPair.privateKey;
    const publicJwk = await exportJWK(keyPair.publicKey);
    publicJwk.kid = 'idp-kid';
    publicJwk.alg = 'RS256';
    providerJwks = { keys: [publicJwk as JWK] };
  });

  function mint(claims: Record<string, unknown>): Promise<string> {
    return new SignJWT({ sub: 'alice', aud: `http://${HOST}`, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-kid' })
      .setIssuer(ISSUER)
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  let warnings: string[] = [];

  async function authorizationFor(jwt: string, tenant?: TenantResolver, tenantRequired?: boolean) {
    const scope = createMockScopeEntry({ auth: { mode: 'transparent' } as never });
    warnings = [];
    (scope.logger.warn as jest.Mock).mockImplementation((message: string) => warnings.push(message));
    const auth = scope.auth as unknown as Record<string, unknown>;
    auth['issuer'] = ISSUER;
    auth['options'] = {
      mode: 'transparent',
      expectedAudience: `http://${HOST}`,
      providerConfig: { id: 'idp', jwks: providerJwks },
      ...(tenant !== undefined && { tenant }),
      ...(tenantRequired !== undefined && { tenantRequired }),
    };
    const input = createMockHttpRequest({
      method: 'POST',
      path: '/',
      headers: { host: HOST, authorization: `Bearer ${jwt}` },
    });
    const deps = new Map<unknown, unknown>([[JwksService, new JwksService()]]);
    const flow = new SessionVerifyFlow(createMetadata(), input as never, scope, jest.fn(), deps as never);
    const { output } = await runFlowStages(flow, ['parseInput', 'verifyIfJwt', 'deriveUser', 'buildAuthorizedOutput']);
    return output?.authorization;
  }

  it('reads the tenant from the claim auth.tenant names, and puts it on the auth info', async () => {
    const authorization = await authorizationFor(await mint({ org: { id: 'acme' } }), 'org.id');

    expect(authorization?.tenant).toBe('acme');
    expect(authInfoFromAuthorization(authorization as never).extra.tenant).toBe('acme');
  });

  it('reads the tenant with a function of the claims', async () => {
    const authorization = await authorizationFor(await mint({ tid: 7 }), (claims) => `t-${claims['tid']}`);

    expect(authorization?.tenant).toBe('t-7');
  });

  it('refuses a token without the claim', async () => {
    expect(await authorizationFor(await mint({}), 'org_id')).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining('auth.tenant requires one')]);
  });

  it('says tenantRequired refused the token when no tenant resolver is set', async () => {
    expect(await authorizationFor(await mint({ org_id: 'acme' }), undefined, true)).toBeUndefined();
    expect(warnings).toEqual([
      expect.stringContaining('auth.tenantRequired is true and no auth.tenant resolver is set'),
    ]);
  });

  it('gives no tenant for a token without the claim with tenantRequired: false', async () => {
    const authorization = await authorizationFor(await mint({}), 'org_id', false);

    expect(authorization).toBeDefined();
    expect(authorization).not.toHaveProperty('tenant');
  });

  it('builds the same authorization and auth info as before without auth.tenant', async () => {
    const authorization = await authorizationFor(await mint({ org_id: 'acme' }));

    expect(authorization).not.toHaveProperty('tenant');
    expect(authInfoFromAuthorization(authorization as never).extra).not.toHaveProperty('tenant');
  });
});
