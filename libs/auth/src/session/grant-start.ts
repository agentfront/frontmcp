/** The access token claim that says when its grant started (epoch seconds). Only the server writes it. */
export const GRANT_START_CLAIM = 'frontmcp_grant_start';

/** How long after its start a grant ends under `future.limitGrantAge`, however often it is refreshed (90 days). */
export const GRANT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** When the grant of a code or refresh token started. A record without a start counts from when it was issued. */
export function grantStartOf(record: { grantStartedAt?: number; createdAt: number }): number {
  return record.grantStartedAt ?? record.createdAt;
}

/** When a grant that started at `startedAt` ends (epoch ms): its user then signs in again. */
export function grantEndsAt(startedAt: number): number {
  return startedAt + GRANT_MAX_AGE_MS;
}

/** When the grant of an access token started (epoch ms), by its claims; undefined when they do not say. */
export function grantStartOfClaims(claims: Readonly<Record<string, unknown>>): number | undefined {
  const startedAt = claims[GRANT_START_CLAIM];
  return typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt * 1000 : undefined;
}
