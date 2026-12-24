import { type GrantTimes } from '../session/grant-times';
import { ISSUING_SERVER_CLAIM } from './issuing-server.utils';
import { SUBJECT_ID_CLAIM } from './subject-identifier';

/** When the grant of the token started, in epoch seconds: this server alone writes it. */
const GRANT_START_CLAIM = 'frontmcp_grant_start';

/** Claims an access token of this server writes itself, besides the ones named by a constant. */
const OWN_JWT_CLAIMS = [
  'sub',
  'iss',
  'aud',
  'exp',
  'iat',
  'nbf',
  'jti',
  'scope',
  'email',
  'name',
  'picture',
  'roles',
  'consent',
  'federated',
  'authorized_apps',
  'client_id',
];

/** When the user signed in (OIDC Core §2), in epoch seconds: this server writes it, and a sign-in may name it. */
const AUTH_TIME_CLAIM = 'auth_time';

let reservedJwtClaims: ReadonlySet<string> | undefined;

/** Whether this server writes the claim itself, so a sign-in's custom claims never set it; built on first use. */
export function isReservedJwtClaim(key: string): boolean {
  reservedJwtClaims ??= new Set<string>([...OWN_JWT_CLAIMS, SUBJECT_ID_CLAIM, ISSUING_SERVER_CLAIM, GRANT_START_CLAIM]);
  return reservedJwtClaims.has(key);
}

/** Whether a provider's claims say that nobody checked the user's email; one that does not say leaves it open. */
export function isUnverifiedEmail(claims: Readonly<Record<string, unknown>> | undefined): boolean {
  const verified = claims?.['email_verified'];
  return verified === false || verified === 'false';
}

/**
 * The claims for the times of a grant, set over a sign-in's custom claims: when it started, and `auth_time`, the time of
 * the sign-in, or the one the sign-in named when that is a number and not later. Without either, `auth_time` is undefined.
 */
export function grantTimeClaims(
  { startedAt, signedInAt }: GrantTimes,
  named?: unknown,
): { [AUTH_TIME_CLAIM]: number | undefined; [GRANT_START_CLAIM]: number } {
  const known = signedInAt === undefined ? undefined : Math.floor(signedInAt / 1000);
  const grantStart = Math.floor(startedAt / 1000);
  const usesNamed = typeof named === 'number' && Number.isFinite(named) && named <= (known ?? grantStart);
  return { [AUTH_TIME_CLAIM]: usesNamed ? named : known, [GRANT_START_CLAIM]: grantStart };
}

/** The times of the grant of a verified token. One that names no start counts from when it was issued (`iat`). */
export function grantTimesOfToken(tokenClaims: Readonly<Record<string, unknown>>): GrantTimes | undefined {
  const issuedAt = epochMsOf(tokenClaims['iat']);
  const grantStart = epochMsOf(tokenClaims[GRANT_START_CLAIM]);
  if (issuedAt === undefined) return undefined;
  const signedInAt = epochMsOf(tokenClaims[AUTH_TIME_CLAIM]);
  return {
    startedAt: Math.min(grantStart ?? issuedAt, issuedAt),
    ...(signedInAt !== undefined && { signedInAt }),
  };
}

function epochMsOf(seconds: unknown): number | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

/** The custom claims a verified token got from its sign-in: every claim this server does not write itself. */
export function signInClaimsOf(tokenClaims: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(tokenClaims).filter(
      ([key, value]) => value !== undefined && key !== AUTH_TIME_CLAIM && !isReservedJwtClaim(key),
    ),
  );
}
