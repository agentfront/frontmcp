import { isAnonymousSubject } from '../authorities/authorities.context';
import { isIssuedWithoutGrantStart } from './sign-in-claims';

/** The options that decide whether an "authorize this app" link asks for a sign-in. */
export interface IncrementalSignInOptions {
  mode?: string;
  incrementalAuth?: { enabled?: boolean; requireSignIn?: boolean };
}

/** A user as an "authorize this app" ticket or a sign-in names them. */
export interface SignedInSubject {
  sub: string;
  subjectIssuer?: string;
}

/**
 * Whether opening an "authorize this app" link asks for a sign-in as its user. Local mode asks for one outside the
 * browser that signed that user in here (`incrementalAuth.requireSignIn`, on unless false). Remote mode always sends the
 * user to the provider, so that the new token has the provider's token.
 */
export function incrementalAuthRequiresSignIn(options: object | undefined): boolean {
  const { mode, incrementalAuth } = (options ?? {}) as IncrementalSignInOptions;
  if (mode !== 'local' && mode !== 'remote') return false;
  if (incrementalAuth === undefined || incrementalAuth.enabled === false) return false;
  return mode === 'remote' || incrementalAuth.requireSignIn !== false;
}

/**
 * Whether a caller's link may add an app to what they have. A token of this server without the start of a grant, as an
 * earlier version issued them, has none, so its link is an ordinary sign-in. An anonymous caller never signed in: their
 * link adds the app where `requireSignIn: false` asks nobody to, and is an ordinary sign-in elsewhere.
 */
export function namesGrantToExpand(
  tokenClaims: Readonly<Record<string, unknown>>,
  options: object | undefined,
): boolean {
  if (!isIssuedWithoutGrantStart(tokenClaims)) return true;
  return isAnonymousSubject(tokenClaims['sub']) && !incrementalAuthRequiresSignIn(options);
}

/** Whether that sign-in can name the ticket's user: local mode's sign-in page names only users the server named. */
export function signInCanNameTicketUser(options: object | undefined, ticket: { subjectIssuer?: string }): boolean {
  return (options as IncrementalSignInOptions | undefined)?.mode !== 'local' || ticket.subjectIssuer === undefined;
}

/** Whether two subjects name the same user: the same `sub`, named by the same issuer (`ownIssuer` counts as none). */
export function isSameSubject(a: SignedInSubject, b: SignedInSubject, ownIssuer?: string): boolean {
  const other = (issuer: string | undefined) => (issuer === ownIssuer ? undefined : issuer);
  return a.sub === b.sub && other(a.subjectIssuer) === other(b.subjectIssuer);
}

/** A sign-in at an "authorize this app" link: adds the app, named another user, or got a subject made for it alone. */
export type IncrementalSignInResult = 'accepted' | 'account-mismatch' | 'per-session-subject';

/**
 * Whether a sign-in at an "authorize this app" link may add the app: only as the link's user (`isSameSubject`). A
 * subject made up for that sign-in alone (`perSessionSubject`, `login.subject` per-session) never names that user.
 */
export function checkIncrementalSignIn(
  ticket: SignedInSubject,
  signedIn: SignedInSubject,
  options: { ownIssuer?: string; perSessionSubject?: boolean } = {},
): IncrementalSignInResult {
  if (isSameSubject(ticket, signedIn, options.ownIssuer)) return 'accepted';
  return options.perSessionSubject ? 'per-session-subject' : 'account-mismatch';
}
