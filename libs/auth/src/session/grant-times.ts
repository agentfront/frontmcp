/** The two times of a grant (epoch ms), kept on every record of it: when it started, and when its user signed in. */
export interface GrantTimes {
  /** When this server started the grant, which its refresh tokens count their end from. */
  startedAt: number;
  /** When the user signed in, which may be earlier, at an identity provider; absent when this server doesn't know. */
  signedInAt?: number;
}

/** How long after its start a grant ends, however often it is refreshed (90 days). */
export const GRANT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** When a grant that started at `startedAt` ends (epoch ms): its user then signs in again. */
export function grantEndsAt(startedAt: number): number {
  return startedAt + GRANT_MAX_AGE_MS;
}

/** Whether the grant with these times has ended: nothing more is issued from it. */
export function grantHasEnded({ startedAt }: GrantTimes): boolean {
  return Date.now() >= grantEndsAt(startedAt);
}

/** The times of the grant of a code or refresh token. A record without them counts from when it was issued. */
export function grantTimesOf(record: { grantTimes?: GrantTimes; createdAt: number }): GrantTimes {
  return record.grantTimes ?? { startedAt: record.createdAt };
}

/** The times a new record at `now` keeps: those given, neither later than `now`, or a grant that starts now. */
export function grantTimesAt(now: number, times: GrantTimes = { startedAt: now }): GrantTimes {
  return {
    startedAt: Math.min(times.startedAt, now),
    ...(times.signedInAt !== undefined && { signedInAt: Math.min(times.signedInAt, now) }),
  };
}

/** Whether a value read from a signed payload is a grant's times. */
export function isGrantTimes(value: unknown): value is GrantTimes {
  if (typeof value !== 'object' || value === null) return false;
  const { startedAt, signedInAt } = value as Record<string, unknown>;
  return Number.isFinite(startedAt) && (signedInAt === undefined || Number.isFinite(signedInAt));
}
