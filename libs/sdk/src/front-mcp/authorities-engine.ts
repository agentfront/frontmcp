import {
  AuthoritiesContextBuilder,
  AuthoritiesEngine,
  AuthoritiesEvaluatorRegistry,
  AuthoritiesProfileRegistry,
  mayIssuerNameTenant,
  UNLISTED_TENANT_MESSAGE,
  type AuthoritiesEvaluator,
  type AuthoritiesPolicyMetadata,
  type AuthoritiesScopeMapping,
} from '@frontmcp/auth';

import { type FrontMcpLogger } from '../common';

/** The authorities engine for `@FrontMcp({ authorities })`: its `profiles` and `evaluators`. */
export function createAuthoritiesEngine(config: Record<string, unknown>): AuthoritiesEngine {
  const profileRegistry = new AuthoritiesProfileRegistry();
  if (config['profiles']) {
    profileRegistry.registerAll(config['profiles'] as Record<string, AuthoritiesPolicyMetadata>);
  }
  const evaluatorRegistry = new AuthoritiesEvaluatorRegistry();
  if (config['evaluators']) {
    evaluatorRegistry.registerAll(config['evaluators'] as Record<string, AuthoritiesEvaluator>);
  }
  return new AuthoritiesEngine(profileRegistry, evaluatorRegistry);
}

type ContextBuilderOptions = NonNullable<ConstructorParameters<typeof AuthoritiesContextBuilder>[0]>;

/** How many pairs of an issuer and a tenant are kept as logged, before they are logged anew. */
const MAX_LOGGED_TENANTS = 1000;

/**
 * Whether another issuer than the scope's own may name a tenant, by the scope's auth options. One it may not is logged
 * once: rules are evaluated many times in a request.
 */
function issuerTenantCheck(
  authOptions: (claims: Readonly<Record<string, unknown>>) => object | undefined,
  logger: Pick<FrontMcpLogger, 'warn'> | undefined,
): NonNullable<ContextBuilderOptions['mayIssuerNameTenant']> {
  const logged = new Set<string>();
  return (issuer, tenant, claims) => {
    if (mayIssuerNameTenant(authOptions(claims), issuer, tenant)) return true;
    const pair = JSON.stringify([issuer, tenant]);
    if (!logged.has(pair)) {
      if (logged.size >= MAX_LOGGED_TENANTS) logged.clear();
      logged.add(pair);
      logger?.warn(`authorities: ${UNLISTED_TENANT_MESSAGE}`, { issuer, tenant });
    }
    return false;
  };
}

/**
 * What a scope enforces `@FrontMcp({ authorities })` with: the engine, the context builder and the scope mapping.
 * `authOptions` are the scope's for a caller with these claims, which say which tenants another issuer than its own may
 * name.
 */
export function authoritiesFromConfig(
  config: Record<string, unknown>,
  authOptions: (claims: Readonly<Record<string, unknown>>) => object | undefined = () => undefined,
  logger?: Pick<FrontMcpLogger, 'warn'>,
): {
  engine: AuthoritiesEngine;
  contextBuilder: AuthoritiesContextBuilder;
  scopeMapping: AuthoritiesScopeMapping | undefined;
} {
  return {
    engine: createAuthoritiesEngine(config),
    contextBuilder: new AuthoritiesContextBuilder({
      claimsMapping: config['claimsMapping'] as ContextBuilderOptions['claimsMapping'],
      claimsResolver: config['claimsResolver'] as ContextBuilderOptions['claimsResolver'],
      relationshipResolver: config['relationshipResolver'] as ContextBuilderOptions['relationshipResolver'],
      mayIssuerNameTenant: issuerTenantCheck(authOptions, logger),
      logger,
    }),
    scopeMapping: config['scopeMapping'] as AuthoritiesScopeMapping | undefined,
  };
}
