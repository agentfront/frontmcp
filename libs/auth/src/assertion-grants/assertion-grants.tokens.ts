// How a token this server issued for an assertion grant is told from the token of a sign-in.
import { GrantFromAssertionError } from '../errors/auth-internal.errors';
import { ID_JAG_ENTRY_CLAIM } from '../id-jag/id-jag.constants';
import type { GrantTimes } from '../session/grant-times';
import { JWT_BEARER_GRANT_TYPE } from './assertion-grants.constants';
import { WAG_GRANT_PROFILE } from './wag/wag.constants';

type Claims = Readonly<Record<string, unknown>>;

/** Whether a token of this server was issued for an ID-JAG: it names the entry it was issued under, or the grant. */
export function isIdJagToken(tokenClaims: Claims): boolean {
  return tokenClaims[ID_JAG_ENTRY_CLAIM] !== undefined || tokenClaims['gty'] === JWT_BEARER_GRANT_TYPE;
}

/** The `id-jag` entry a token names: its issuer, and which state of the entry it was (`idJagEntryKeys`). */
export interface IdJagEntryRef {
  issuer: string;
  entry: string;
}

/** The entry a token says it was issued under; undefined for a token that names none. */
export function idJagEntryOf(claims: Claims): IdJagEntryRef | undefined {
  const named = claims[ID_JAG_ENTRY_CLAIM];
  if (typeof named !== 'object' || named === null) return undefined;
  const { iss, entry } = named as Record<string, unknown>;
  return typeof iss === 'string' && typeof entry === 'string' ? { issuer: iss, entry } : undefined;
}

/** Whether a token of this server was issued for an assertion grant, an ID-JAG or a WAG, rather than for a sign-in. */
export function isAssertionGrantToken(tokenClaims: Claims): boolean {
  return isIdJagToken(tokenClaims) || tokenClaims['gty'] === WAG_GRANT_PROFILE;
}

/**
 * Refuse the claims of a token that names an assertion grant entry as the claims of another grant: an authorization code
 * or a refresh token. Such a token ends with its entry, which none of them knows.
 * @throws GrantFromAssertionError
 */
export function assertNamesNoGrantEntry(claims: Claims | undefined): void {
  if (claims === undefined) return;
  const isWag = claims['gty'] === WAG_GRANT_PROFILE && namesEntry(claims['wag']);
  if (isWag || namesEntry(claims[ID_JAG_ENTRY_CLAIM])) throw new GrantFromAssertionError();
}

/**
 * Whether a stored authorization code or refresh token carries the claims of an assertion grant's token instead of those
 * of a sign-in. None is issued with them, so one that names such a grant is not redeemed. A record that keeps the times
 * of its grant was made from a sign-in: there the claim is one the host's own `authenticate()` returned.
 */
export function isRecordOfAssertionGrant(record: { grantTimes?: GrantTimes; customClaims?: Claims }): boolean {
  return record.grantTimes === undefined && isAssertionGrantToken(record.customClaims ?? {});
}

/** Whether a claim is the reference to an entry this server writes: `iss` and `entry`. */
function namesEntry(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const { iss, entry } = value as Record<string, unknown>;
  return typeof iss === 'string' && typeof entry === 'string';
}
