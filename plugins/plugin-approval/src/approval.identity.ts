/**
 * Who a call's approvals belong to.
 *
 * @module @frontmcp/plugin-approval
 */

import {
  isAnonymousSubject,
  isPrincipalIdentity,
  keptIssuerOf,
  qualifiedSubject,
  tenantOf,
  type FrontMcpContext,
} from '@frontmcp/sdk';
import { randomUUID } from '@frontmcp/utils';

export interface ApprovalIdentity {
  /** Key for session-scoped approvals. */
  sessionId: string;
  /** Key for user-scoped approvals, when the call has an authenticated principal (see {@link approvalUserId}). */
  userId: string | undefined;
}

type ApprovalCallerContext = Pick<FrontMcpContext, 'verifiedSessionId' | 'authInfo'>;

/**
 * The issuer and tenant a subject was named with, from the request's auth info.
 *
 * @experimental
 */
export interface ApprovalUserIssuer {
  /**
   * The issuer of a token from another issuer than the server's own (`authInfo.extra.principalIssuer`), or, on a server
   * whose apps sign users in in more than one way, of the app's sign-in (`authInfo.extra.signInIssuer`).
   */
  principalIssuer?: string;
  /** The caller's tenant (`auth.tenant`). */
  tenant?: string;
}

/** The prefix of the key a call with neither a verified session nor a principal gets. */
const UNIDENTIFIED_SESSION_PREFIX = 'unidentified:';

/** Whether a session key names no one: no approval granted to it can ever match a later call. */
export function isUnidentifiedSession(sessionId: string): boolean {
  return sessionId.startsWith(UNIDENTIFIED_SESSION_PREFIX);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Whether an id has a `principalScopeIdentity()` form; such user ids are keyed apart from records kept before. */
export function isPrincipalFormId(id: string): boolean {
  return isPrincipalIdentity(id);
}

/** The session key of a call without a verified session; a principal-form user's prefix is one no earlier key has. */
function statelessSessionIdOf(userId: string): string {
  return isPrincipalFormId(userId) ? `stateless-caller:${userId}` : `stateless-user:${userId}`;
}

/**
 * The user id a subject's approvals are kept under: the subject itself for the server's own issuer without a tenant, as
 * before. A tenant's user, a user named with an issuer, or a subject spelled like one, gets `principalScopeIdentity()`.
 *
 * @experimental
 */
export function approvalUserId(subject: string, issuedBy: ApprovalUserIssuer = {}): string {
  if (isAnonymousSubject(subject)) return subject;
  return qualifiedSubject(subject, { issuer: issuedBy.principalIssuer, tenant: issuedBy.tenant });
}

/**
 * The session and user that a call's approvals are read from and granted to.
 *
 * Only a verified session keys session approvals; a stateless call (shared or per-request session
 * id) is keyed by its principal, and a call with neither gets a key no other call can match.
 */
export function resolveApprovalIdentity(ctx: ApprovalCallerContext | undefined): ApprovalIdentity {
  const extra = ctx?.authInfo?.extra;
  const subject =
    nonEmptyString(extra?.['userId']) ?? nonEmptyString(extra?.['sub']) ?? nonEmptyString(ctx?.authInfo?.clientId);
  const userId =
    subject &&
    approvalUserId(subject, { principalIssuer: keptIssuerOf(ctx?.authInfo), tenant: tenantOf(ctx?.authInfo) });
  const sessionId = nonEmptyString(ctx?.verifiedSessionId);

  if (sessionId) {
    return { sessionId, userId };
  }

  return { sessionId: userId ? statelessSessionIdOf(userId) : `${UNIDENTIFIED_SESSION_PREFIX}${randomUUID()}`, userId };
}
