import { isAnonymousSubject, issuerTenantSubjectKey, tenantOf } from '@frontmcp/auth';
import { sha256Hex } from '@frontmcp/utils';

import { IDEMPOTENCY_KEY_META, MAX_IDEMPOTENCY_KEY_LENGTH } from '../../common/metadata/idempotency.metadata';
import { callerOf, FILLED_IN_ISSUERS, isFilledInCaller } from '../../common/utils/issuer-subject.utils';
import { InvalidRequestParamsError } from '../../errors';

/** Printable ASCII, no spaces: what an `Idempotency-Key` header takes, and safe to log. */
const KEY_PATTERN = /^[\x21-\x7e]+$/;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The key a client sent in the request's `_meta`; a value that is not a usable key is refused as invalid params. */
export function requestIdempotencyKey(requestMeta: unknown): string | undefined {
  if (typeof requestMeta !== 'object' || requestMeta === null) return undefined;
  const value: unknown = Reflect.get(requestMeta, IDEMPOTENCY_KEY_META);
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > MAX_IDEMPOTENCY_KEY_LENGTH || !KEY_PATTERN.test(value)) {
    throw new InvalidRequestParamsError(
      `_meta["${IDEMPOTENCY_KEY_META}"] must be a string of 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} printable ASCII characters`,
    );
  }
  return value;
}

/** The key of a task's own run: the same on every run of the task, so a resumed task keeps it. */
export function taskIdempotencyKey(taskId: string): string {
  return sha256Hex(`task:${taskId}`);
}

/**
 * A call's idempotency key: the one an in-process dispatcher set, else the client's from `_meta`, else the task's when
 * the task runner runs it.
 */
export function resolveIdempotencyKey(
  ctx: unknown,
  requestMeta: unknown,
  taskId: string | undefined,
): string | undefined {
  const dispatched = typeof ctx === 'object' && ctx !== null ? Reflect.get(ctx, 'idempotencyKey') : undefined;
  return (
    nonEmptyString(dispatched) ??
    requestIdempotencyKey(requestMeta) ??
    (taskId ? taskIdempotencyKey(taskId) : undefined)
  );
}

/** The auth info of a call, as far as {@link idempotencyOwner} reads it. */
type CallAuthInfo = { token?: string; clientId?: string; user?: unknown; extra?: Record<string, unknown> };

/**
 * Who a stored result belongs to: the signed-in user of its issuer and tenant, else the verified session. Undefined
 * for an anonymous caller without a session, whose results are never stored, so nobody else can replay them.
 *
 * A host may name less of a caller in process. A client id alone names an application, so the result belongs to it with
 * the caller's token; a caller without an id has the session's results with the tenant and the token it gives.
 */
export function idempotencyOwner(
  context: { authInfo?: CallAuthInfo; verifiedSessionId?: string } | undefined,
): string | undefined {
  const { authInfo, verifiedSessionId } = context ?? {};
  const caller = callerOf(authInfo);
  const token = nonEmptyString(authInfo?.token);
  const isFilledIn = isFilledInCaller(authInfo);
  if (caller && !isAnonymousSubject(caller.sub) && !isFilledIn) {
    const owner = `user:${issuerTenantSubjectKey(caller.issuer, caller.tenant, caller.sub)}`;
    return token && caller.isClientId ? withToken(owner, token) : owner;
  }
  if (!nonEmptyString(verifiedSessionId)) return undefined;
  const session = `session:${verifiedSessionId}`;
  // An anonymous caller of a verified request has its session alone: its token may be another on each request
  const isVerified = caller?.issuer && !FILLED_IN_ISSUERS.includes(caller.issuer) && !isFilledIn;
  if (isVerified) return session;
  const tenant = tenantOf(authInfo);
  const owner = tenant === undefined ? session : `${session}:tenant:${encodeURIComponent(tenant)}`;
  return token ? withToken(owner, token) : owner;
}

function withToken(owner: string, token: string): string {
  return `${owner}:token:${sha256Hex(token)}`;
}
