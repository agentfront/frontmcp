/**
 * What a server that accepts users of issuers besides its own does with the names those issuers give.
 */
import { subjectFromProvider } from '@frontmcp/auth';
import {
  isLocalMode,
  isRemoteMode,
  isTransparentMode,
  mayIssuerNameTenant,
  normalizeIssuer,
  type AuthOptions,
} from '@frontmcp/auth/schemas';

import { type FrontMcpLogger, type ScopeEntry } from '../common';

type NamingScope = Pick<ScopeEntry, 'metadata' | 'auth'>;

/** The provider settings that say which issuers its tokens may have. */
interface AcceptedIssuers {
  provider?: string;
  providerConfig?: { additionalIssuers?: string[]; verifyIssuer?: boolean };
}

export const SUBJECT_WITHOUT_ISSUER_WARNING =
  'This server accepts users of several issuers, and "user.sub" in its rules, relationships and event audiences is ' +
  'the subject alone, so a user of another issuer with the same subject matches too. Set ' +
  'future: { qualifiedSubjects: true } to name the issuer in it, or compare "user.principalIssuer" beside ' +
  '"user.subject"; 2.0 names the issuer by default.';

export const TENANT_OF_ANY_ISSUER_WARNING =
  'This server accepts users of several issuers, and each issuer may name every tenant. List the tenants of each ' +
  'additional issuer in auth.issuerTenants; 2.0 accepts only the ones listed there.';

/** How a scope names the users of other issuers in rules, and which tenants those issuers may name. */
export function issuerNamingOf(scope: NamingScope) {
  return {
    qualifiesSubjects: scope.metadata.future?.qualifiedSubjects === true,
    mayIssuerNameTenant: (issuer: string, tenant: string) => mayIssuerNameTenant(scope.auth?.options, issuer, tenant),
  };
}

/** Whether the users of a server may be named by another issuer than its own. */
export function acceptsOtherIssuers(options: AuthOptions | undefined): boolean {
  if (!options) return false;
  if (isLocalMode(options)) return Boolean(options.providers?.length) && subjectFromProvider(options);
  if (!isTransparentMode(options) && !isRemoteMode(options)) return false;
  const { provider, providerConfig } = options as AcceptedIssuers;
  if (providerConfig?.verifyIssuer === false) return true;
  const ownIssuer = normalizeIssuer(provider);
  return (providerConfig?.additionalIssuers ?? []).some((issuer) => normalizeIssuer(issuer) !== ownIssuer);
}

/** Say once what the names of other issuers count for, where a setting of 2.0 is not made. */
export function warnAboutOtherIssuers(scope: NamingScope, logger: FrontMcpLogger): void {
  const options = scope.auth?.options as AuthOptions | undefined;
  if (!acceptsOtherIssuers(options)) return;
  const { authorities, events, future } = scope.metadata as {
    authorities?: { claimsMapping?: { tenantId?: string } };
    events?: unknown;
    future?: { qualifiedSubjects?: boolean };
  };
  if ((authorities || events) && !future?.qualifiedSubjects) logger.warn(SUBJECT_WITHOUT_ISSUER_WARNING);
  const { tenant, issuerTenants } = options as { tenant?: unknown; issuerTenants?: unknown };
  const readsTenants = tenant !== undefined || authorities?.claimsMapping?.tenantId !== undefined;
  if (readsTenants && issuerTenants === undefined) logger.warn(TENANT_OF_ANY_ISSUER_WARNING);
}
