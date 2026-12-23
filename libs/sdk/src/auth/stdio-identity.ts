import {
  allowsPublicAccess,
  deriveTypedUser,
  isAnonymousSubject,
  resolvePrincipal,
  tokenTenantOf,
  type AuthOptions,
  type PrincipalResolver,
  type StdioIdentityClaims,
  type TokenTenantOptions,
} from '@frontmcp/auth';

import type { Authorization } from '../common';
import { verifyTokenAsLocalRequest } from '../direct/token-auth-info';
import { AuthConfigurationError } from '../errors';
import type { Scope } from '../scope/scope.instance';
import { withSignInIssuer } from './session-scope-identity';

/** The environment variable a stdio server reads its caller's token from, for `auth.stdio.identity: 'env'`. */
export const STDIO_TOKEN_ENV = 'FRONTMCP_STDIO_TOKEN';

/** The issuer of an `'os-user'` identity: no one verified it. */
export const OS_USER_ISSUER = 'urn:frontmcp:os-user';

/**
 * The caller of a stdio server, as `auth.stdio` names it: a verified token, the local OS user, or the claims a
 * function builds from the environment. Undefined without `auth.stdio`, so the caller stays anonymous.
 *
 * @throws AuthConfigurationError when the identity cannot be resolved, so the server does not start
 */
export async function resolveStdioAuthorization(
  scope: Scope,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Authorization | undefined> {
  const options = scope.auth?.options as AuthOptions | undefined;
  const stdio = options?.stdio;
  if (!options || !stdio) return undefined;

  if (stdio.identity === 'env') return verifiedTokenAuthorization(scope, stdio.token ?? env[STDIO_TOKEN_ENV]);
  if (stdio.identity === 'os-user') {
    if (!allowsPublicAccess(options)) {
      throw new AuthConfigurationError(
        `auth.stdio.identity 'os-user' is unverified, and auth mode '${options.mode}' admits no anonymous callers`,
        { suggestion: `Use identity 'env' with a token in ${STDIO_TOKEN_ENV}, or a function that verifies one.` },
      );
    }
    return claimsAuthorization(scope, options, osUserClaims());
  }

  const claims = await stdio.identity(env);
  return claims === undefined ? undefined : claimsAuthorization(scope, options, claims);
}

async function verifiedTokenAuthorization(scope: Scope, token: string | undefined): Promise<Authorization> {
  if (!token) {
    throw new AuthConfigurationError(`auth.stdio.identity 'env' found no token`, {
      suggestion: `Set ${STDIO_TOKEN_ENV} in the environment the MCP client starts the server with, or auth.stdio.token.`,
    });
  }
  let authorization: Authorization;
  try {
    authorization = await verifyTokenAsLocalRequest(scope, token);
  } catch (error) {
    throw new AuthConfigurationError(
      `auth.stdio.identity 'env': the server's auth refused the token (${(error as Error).message})`,
      { suggestion: `Give ${STDIO_TOKEN_ENV} a token this server's auth mode verifies, and that has not expired.` },
    );
  }
  if (isAnonymousSubject(authorization.user.sub)) {
    throw new AuthConfigurationError(`auth.stdio.identity 'env': the token names no caller`);
  }
  return authorization;
}

function osUserClaims(): StdioIdentityClaims {
  const { username } = (require('node:os') as typeof import('node:os')).userInfo();
  return { sub: `os-user:${username}`, name: username, iss: OS_USER_ISSUER };
}

async function claimsAuthorization(
  scope: Scope,
  options: AuthOptions,
  claims: StdioIdentityClaims,
): Promise<Authorization> {
  if (typeof claims?.sub !== 'string' || claims.sub === '' || isAnonymousSubject(claims.sub)) {
    throw new AuthConfigurationError('auth.stdio.identity returned claims without a sub naming a caller');
  }
  const resolvers = options as TokenTenantOptions & { principal?: PrincipalResolver };
  const { tenant, accepted } = tokenTenantOf(claims, resolvers);
  if (!accepted) {
    throw new AuthConfigurationError(
      resolvers.tenant === undefined
        ? 'auth.tenantRequired is true and no auth.tenant resolver is set, so every auth.stdio.identity caller is refused'
        : 'auth.stdio.identity returned claims that name no tenant, and auth.tenant requires one',
      {
        suggestion:
          resolvers.tenant === undefined
            ? 'Set auth.tenant to the claim that names the tenant, or remove auth.tenantRequired.'
            : 'Return the claim auth.tenant reads, or set auth.tenantRequired: false.',
      },
    );
  }
  return withSignInIssuer(scope, {
    token: '',
    user: deriveTypedUser(claims),
    principal: await resolvePrincipal(claims, resolvers.principal),
    ...(tenant !== undefined && { tenant }),
  });
}
