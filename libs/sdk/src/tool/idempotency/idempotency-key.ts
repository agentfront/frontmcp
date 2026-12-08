import { isAnonymousSubject, issuerTenantSubjectKey, tenantOf } from '@frontmcp/auth';
import { sha256Hex } from '@frontmcp/utils';

import { IDEMPOTENCY_KEY_META, MAX_IDEMPOTENCY_KEY_LENGTH } from '../../common/metadata/idempotency.metadata';
import { resolveIssuer } from '../../common/utils/issuer-subject.utils';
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

/**
 * Who a stored result belongs to: the signed-in user of its issuer and tenant, else the verified session. Undefined
 * for an anonymous caller without a session, whose results are never stored, so nobody else can replay them.
 */
export function idempotencyOwner(
  context:
    | { authInfo?: { clientId?: string; extra?: Record<string, unknown> }; verifiedSessionId?: string }
    | undefined,
): string | undefined {
  const extra = context?.authInfo?.extra;
  const user =
    nonEmptyString(extra?.['userId']) ?? nonEmptyString(extra?.['sub']) ?? nonEmptyString(context?.authInfo?.clientId);
  if (user && !isAnonymousSubject(user)) {
    return `user:${issuerTenantSubjectKey(resolveIssuer(context?.authInfo), tenantOf(context?.authInfo), user)}`;
  }
  const session = nonEmptyString(context?.verifiedSessionId);
  return session ? `session:${session}` : undefined;
}
