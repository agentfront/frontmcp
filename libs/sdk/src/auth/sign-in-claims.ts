import { SUBJECT_ID_CLAIM } from '@frontmcp/auth';
import { ISSUING_SERVER_CLAIM } from '@frontmcp/auth/schemas';

/** Claims an access token of this server writes itself; the custom claims of a sign-in never set them. */
export const RESERVED_JWT_CLAIMS: ReadonlySet<string> = new Set<string>([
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
  SUBJECT_ID_CLAIM,
  ISSUING_SERVER_CLAIM,
]);

/** The custom claims a verified token got from its sign-in: every claim this server does not write itself. */
export function signInClaimsOf(tokenClaims: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(tokenClaims).filter(([key, value]) => value !== undefined && !RESERVED_JWT_CLAIMS.has(key)),
  );
}
