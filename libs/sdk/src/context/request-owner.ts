/**
 * Requests for work that does not belong to the request that happens to run it.
 *
 * Work runs in the request of the one it is for, fixed when the work is handed over (registered, stored, queued or
 * started). {@link followUpRequest} is for later work of a caller whose request is running at that moment,
 * {@link ownRequest} for a caller known only from a record, or for nobody.
 */
import { isAnonymousSubject, normalizeIssuer, tenantOf } from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';
import {
  randomUUID,
  runOutsideRequest,
  runRequestExclusive,
  startOutsideRequest,
  type RequestEntry,
} from '@frontmcp/utils';

import { type ScopeEntry } from '../common/entries/scope.entry';
import { resolveIssuer } from '../common/utils/issuer-subject.utils';
import { FrontMcpContext } from './frontmcp-context';
import { contextStorageOf, type FrontMcpContextStorage } from './frontmcp-context-storage';

/** Whom a request made by {@link ownRequest} names, and what it takes over from the running one. */
export interface RequestOwner {
  /** The caller; none names nobody. */
  authInfo?: Partial<AuthInfo>;
  /** Default: a new `anon:<uuid>`. */
  sessionId?: string;
  /** The platform's bindings. Default: the running request's, since they belong to the deployment. */
  platformEnv?: unknown;
  /** Starts a trace of its own. Default: the running request's trace goes on. */
  newTrace?: boolean;
}

const OUTSIDE: RequestEntry = { run: runOutsideRequest, start: startOutsideRequest };

/** An entry that runs its work in `context()`, with every other FrontMCP store unset. */
function entryInto(storage: FrontMcpContextStorage, context: () => FrontMcpContext): RequestEntry {
  const run = <R>(fn: () => R): R => {
    const entered = context();
    return runOutsideRequest(() => storage.runWithContext(entered, fn) as R);
  };
  return { run, start: (fn) => runRequestExclusive(() => run(fn)) };
}

/**
 * A new request that names `owner`, or nobody for `{}`: no headers, client address, client info, transport or context
 * tokens. The trace and bindings it takes over are read now; every `run` and `start` of the entry share the one
 * request, made on the first. A scope without a context storage runs the work outside every request.
 */
export function ownRequest(scope: ScopeEntry, owner: RequestOwner): RequestEntry {
  const storage = contextStorageOf(scope);
  if (!storage) return OUTSIDE;
  const running = storage.getStore();
  const args = {
    sessionId: owner.sessionId ?? `anon:${randomUUID()}`,
    authInfo: owner.authInfo,
    scopeId: scope.id,
    traceContext: owner.newTrace ? undefined : running?.traceContext,
    platformEnv: owner.platformEnv ?? running?.platformEnv,
  };
  let context: FrontMcpContext | undefined;
  return entryInto(storage, () => (context ??= storage.createContext(args)));
}

/**
 * Later work for the caller of the running request, such as each view of a stream it opened. Call it inside that
 * request. Every `run` and `start` is a request of its own, with a new request id and with the caller, session,
 * headers, client info and trace of the first, but not with what code stored on the first one's context. Its
 * request-scoped providers are those of any request of the caller: the ones its session keeps, when the server
 * verified one, else built anew. It keeps the context tokens as they are now. Called outside a request, the work runs
 * outside every request.
 */
export function followUpRequest(scope: ScopeEntry): RequestEntry {
  const storage = contextStorageOf(scope);
  const template = storage?.getStore()?.followUpTemplate();
  if (!storage || !template) return OUTSIDE;
  return entryInto(storage, () => FrontMcpContext.fromFollowUpTemplate(template));
}

/**
 * Whether two auth infos name two different callers: other subjects, the same subject of two issuers or two tenants, or
 * a signed-in caller and an anonymous one. An issuer or a tenant only one of them knows is no difference, since entry
 * points build auth info with different detail; neither is a caller only one of them names, nor the `anon:` ids of two
 * anonymous callers.
 */
export function isOtherCaller(a: Partial<AuthInfo> | undefined, b: Partial<AuthInfo> | undefined): boolean {
  const [subjectA, subjectB] = [subjectOf(a), subjectOf(b)];
  if (subjectA === undefined || subjectB === undefined) return false;
  return (
    subjectA !== subjectB ||
    differ(normalizeIssuer(resolveIssuer(a)), normalizeIssuer(resolveIssuer(b))) ||
    differ(tenantOf(a), tenantOf(b))
  );
}

/** The subject of every anonymous caller. */
const ANONYMOUS = 'anon:';

/** The signed-in subject an auth info names, {@link ANONYMOUS} for an anonymous caller, or undefined when it names nobody. */
function subjectOf(authInfo: Partial<AuthInfo> | undefined): string | undefined {
  const named = namesOf(authInfo);
  return named.find((subject) => !isAnonymousSubject(subject)) ?? (named.length > 0 ? ANONYMOUS : undefined);
}

/** Every subject an auth info holds: the user's, then the client id. */
function namesOf(authInfo: Partial<AuthInfo> | undefined): string[] {
  const extraUser = authInfo?.extra?.['user'] as { sub?: unknown } | undefined;
  return [authInfo?.user?.sub, extraUser?.sub, authInfo?.clientId].filter(
    (subject): subject is string => typeof subject === 'string' && subject !== '',
  );
}

/** Whether both values are known and not the same. */
function differ(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a) && Boolean(b) && a !== b;
}
