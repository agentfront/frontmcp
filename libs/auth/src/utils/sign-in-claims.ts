import { GRANT_START_CLAIM } from '../session/grant-start';
import { ISSUING_SERVER_CLAIM } from './issuing-server.utils';
import { SUBJECT_ID_CLAIM } from './subject-identifier';

/** Claims an access token of this server writes itself, besides `SUBJECT_ID_CLAIM` and `ISSUING_SERVER_CLAIM`. */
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
  GRANT_START_CLAIM,
];

let reservedJwtClaims: ReadonlySet<string> | undefined;

/** Whether this server writes the claim itself, so a sign-in's custom claims never set it; built on first use. */
export function isReservedJwtClaim(key: string): boolean {
  reservedJwtClaims ??= new Set<string>([...OWN_JWT_CLAIMS, SUBJECT_ID_CLAIM, ISSUING_SERVER_CLAIM]);
  return reservedJwtClaims.has(key);
}

/** The custom claims a verified token got from its sign-in: every claim this server does not write itself. */
export function signInClaimsOf(tokenClaims: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(tokenClaims).filter(([key, value]) => value !== undefined && !isReservedJwtClaim(key)),
  );
}

/** Whether the claims of an identity provider say that nobody verified its user's email. */
export function isUnverifiedEmail(claims: Readonly<Record<string, unknown>> | undefined): boolean {
  const verified = claims?.['email_verified'];
  return verified === false || verified === 'false';
}
