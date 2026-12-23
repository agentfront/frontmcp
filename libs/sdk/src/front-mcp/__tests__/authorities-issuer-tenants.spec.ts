import { UNLISTED_TENANT_MESSAGE } from '@frontmcp/auth';

import { authoritiesFromConfig } from '../authorities-engine';

const PARTNER = 'https://partner.example.com';

describe('authoritiesFromConfig with claimsMapping.tenantId', () => {
  const claimsMapping = { tenantId: 'org_id' };
  const authOptions = () => ({ issuerTenants: { [PARTNER]: ['globex'] } });

  const callerOf = (tenant: string, principalIssuer?: string) =>
    ({
      user: { sub: '1042', org_id: tenant },
      extra: { ...(principalIssuer !== undefined && { principalIssuer }) },
    }) as never;

  it('gives a rule the tenant that is listed for the issuer, and logs nothing', () => {
    const logger = { warn: jest.fn() };
    const { contextBuilder } = authoritiesFromConfig({ claimsMapping }, authOptions, logger);

    expect(contextBuilder.build(callerOf('globex', PARTNER)).user.tenantId).toBe('globex');
    expect(contextBuilder.build(callerOf('acme')).user.tenantId).toBe('acme');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('logs a tenant that is not listed once for each issuer and tenant', () => {
    const logger = { warn: jest.fn() };
    const { contextBuilder } = authoritiesFromConfig({ claimsMapping }, authOptions, logger);

    for (const tenant of ['acme', 'acme', 'umbrella', 'acme']) contextBuilder.build(callerOf(tenant, PARTNER));

    expect(logger.warn.mock.calls).toEqual(
      ['acme', 'umbrella'].map((tenant) => [`authorities: ${UNLISTED_TENANT_MESSAGE}`, { issuer: PARTNER, tenant }]),
    );
  });

  it('logs a tenant anew after a thousand others', () => {
    const logger = { warn: jest.fn() };
    const { contextBuilder } = authoritiesFromConfig({ claimsMapping }, authOptions, logger);

    contextBuilder.build(callerOf('acme', PARTNER));
    for (let index = 0; index < 1000; index++) contextBuilder.build(callerOf(`org-${index}`, PARTNER));
    contextBuilder.build(callerOf('acme', PARTNER));

    expect(logger.warn).toHaveBeenCalledTimes(1002);
  });
});
