/**
 * Who a call's approvals belong to.
 *
 * @module @frontmcp/plugin-approval
 */

import { principalScopeIdentity, tenantOf, type FrontMcpContext } from '@frontmcp/sdk';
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
  /** The issuer of a token from another issuer than the server's own (`authInfo.extra.principalIssuer`). */
  principalIssuer?: string;
  /** The caller's tenant (`auth.tenant`); counts only together with `principalIssuer`. */
  tenant?: string;
}

/** The prefix of the key a call with neither a verified session nor a principal gets. */
const UNIDENTIFIED_SESSION_PREFIX = 'unidentified:';

/** The forms `principalScopeIdentity()` names a caller with; an own-issuer subject starting so is named by it too. */
const PRINCIPAL_IDENTITY_PREFIXES = ['principal:', 'issuer-principal:', 'tenant-principal:'];

/** Whether a session key names no one: no approval granted to it can ever match a later call. */
export function isUnidentifiedSession(sessionId: string): boolean {
  return sessionId.startsWith(UNIDENTIFIED_SESSION_PREFIX);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** Whether an id has a `principalScopeIdentity()` form; such user ids are keyed apart from records kept before. */
export function isPrincipalFormId(id: string): boolean {
  return PRINCIPAL_IDENTITY_PREFIXES.some((prefix) => id.startsWith(prefix));
}

/** The session key of a call without a verified session; a principal-form user's prefix is one no earlier key has. */
function statelessSessionIdOf(userId: string): string {
  return isPrincipalFormId(userId) ? `stateless-caller:${userId}` : `stateless-user:${userId}`;
}

/**
 * The user id a subject's approvals are kept under: the subject itself for the server's own issuer, as before.
 * Another issuer's user, or an own-issuer subject spelled like one, gets `principalScopeIdentity()`.
 *
 * @experimental
 */
export function approvalUserId(subject: string, issuedBy: ApprovalUserIssuer = {}): string {
  const principalIssuer = nonEmptyString(issuedBy.principalIssuer);
  if (principalIssuer === undefined) {
    if (!isPrincipalFormId(subject)) return subject;
    return principalScopeIdentity({ clientId: subject }) ?? subject;
  }
  const tenant = nonEmptyString(issuedBy.tenant);
  const extra = tenant === undefined ? { principalIssuer } : { principalIssuer, tenant };
  return principalScopeIdentity({ clientId: subject, extra }) ?? subject;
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
  const principalIssuer = nonEmptyString(extra?.['principalIssuer']);
  const tenant = principalIssuer === undefined ? undefined : tenantOf(ctx?.authInfo);
  const userId = subject && approvalUserId(subject, { principalIssuer, tenant });
  const sessionId = nonEmptyString(ctx?.verifiedSessionId);

  if (sessionId) {
    return { sessionId, userId };
  }

  return { sessionId: userId ? statelessSessionIdOf(userId) : `${UNIDENTIFIED_SESSION_PREFIX}${randomUUID()}`, userId };
}
