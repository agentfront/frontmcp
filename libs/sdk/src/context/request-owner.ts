/**
 * Requests for work that does not belong to the request that happens to run it.
 *
 * Work runs in the request of the one it is for, fixed when the work is handed over (registered, stored, queued or
 * started). {@link followUpRequest} is for later work of a caller whose request is running at that moment,
 * {@link ownRequest} for a caller known only from a record, or for nobody.
 */
import { isAnonymousSubject, normalizeIssuer, principalIssuerOf, tenantOf } from '@frontmcp/auth';
import { type AuthInfo } from '@frontmcp/protocol';
import {
  getAsyncContextMode,
  heldTurn,
  randomUUID,
  runOutsideRequest,
  runRequestExclusive,
  startOutsideRequest,
  type RequestEntry,
} from '@frontmcp/utils';

import { type ScopeEntry } from '../common/entries/scope.entry';
import { type ExecutionContextBase } from '../common/interfaces/execution-context.interface';
import { resolveIssuer } from '../common/utils/issuer-subject.utils';
import { FrontMcpContext } from './frontmcp-context';
import { contextStorageOf, type FrontMcpContextStorage } from './frontmcp-context-storage';
import { runAsTool } from './running-tool';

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

/** Runs its work outside every request. */
export const OUTSIDE: RequestEntry = { run: runOutsideRequest, start: startOutsideRequest };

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
    // Shared work runs in no request, so there is no trace to go on
    traceContext: owner.newTrace || running?.bindingsOnly ? undefined : running?.traceContext,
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
 * verified one, else built anew. It keeps the context tokens as they are now. The work that first needs an admitted
 * caller has the server's auth verify it, for the later work too. Called outside a request, the work runs outside
 * every request, and called in work that every caller shares, it runs as such work, with the same bindings.
 */
export function followUpRequest(scope: ScopeEntry): RequestEntry {
  const storage = contextStorageOf(scope);
  const running = storage?.getStore();
  if (!storage || !running) return OUTSIDE;
  if (running.bindingsOnly) return entryInto(storage, () => running);
  const template = running.followUpTemplate();
  return entryInto(storage, () => FrontMcpContext.fromFollowUpTemplate(template));
}

/**
 * Runs `call`, a tool call `execution` makes, in the request `execution` belongs to: the running one, a copy of its own
 * included, or else its own again. An object that keeps no request (an event's) stays in a running request of its
 * caller, and gets a new one that names its caller otherwise, in the session of an in-process client that names nobody;
 * one that belongs to no client either (a channel's `onReply()`) calls tools for whoever runs it.
 *
 * Where requests take turns, the call takes one to enter another request, as code that runs late (a timer, a listener)
 * is awaited by no request. Three cases would wait for a turn that never ends, so the call runs in the one held now: a
 * running request of the same caller, which may await the call, stays the one it runs in; one that may be of the same
 * user of the page, whom each entry point names in its own way, lends its turn to the request of `execution`; and work
 * that the request of `execution` left running enters that request again, since its turn lasts until that work ends.
 * @internal
 */
export function inRequestOf<R>(
  execution: Pick<ExecutionContextBase, 'scope' | 'authInfo' | 'tryGetContext' | '_toolInternal' | '_turnInternal'>,
  call: () => Promise<R>,
): Promise<R> {
  const { scope, authInfo, _toolInternal: tool, _turnInternal: turn } = execution;
  const storage = contextStorageOf(scope);
  const own = execution.tryGetContext();
  const isNamed = subjectOf(authInfo) !== undefined;
  // Every client's request has a session id in its auth info; a channel's object has an empty one
  const sessionId = authInfo?.sessionId;
  if (!storage || !(own || isNamed || sessionId)) return call();

  const running = storage.getStore();
  if (running && running.originId === own?.originId) return call();
  const caller: Caller = own ?? { authInfo };
  const staysWithCaller = !own || getAsyncContextMode() === 'serialized';
  if (running && staysWithCaller && isSameCaller(caller, running)) return call();

  // Only an in-process client may name nobody, and the server itself runs the session of that one
  const entry = own
    ? entryInto(storage, () => own)
    : ownRequest(scope, { authInfo, sessionId: isNamed ? undefined : sessionId });
  const work = () => (tool ? runAsTool(tool, call) : call());
  const isOfHeldTurn = turn !== undefined && turn === heldTurn();
  const mayBeAwaited = running !== undefined && mayBeSameUser(caller.authInfo, running.authInfo);
  return isOfHeldTurn || mayBeAwaited ? entry.run(work) : entry.start(work);
}

/** Whose work it is: a request, or the auth info of an object that keeps none. */
interface Caller {
  readonly authInfo: Partial<AuthInfo>;
  readonly unverifiedRequest?: unknown;
}

/**
 * Whether both are of the same caller. Two that nobody is signed in for are when they have the same anonymous id (or
 * session, for a client without one) and the same token, and no credentials the server has yet to verify.
 */
function isSameCaller(a: Caller, b: Caller): boolean {
  const subject = subjectOf(a.authInfo);
  if (subject !== subjectOf(b.authInfo) || isOtherCaller(a.authInfo, b.authInfo)) return false;
  if (subject !== undefined && !isSignedOut(a.authInfo) && !isSignedOut(b.authInfo)) return true;
  const [idA, idB] = [a, b].map(({ authInfo }) => namesOf(authInfo).find(isAnonymousSubject) ?? authInfo.sessionId);
  const isVerified = !a.unverifiedRequest && !b.unverifiedRequest;
  return isVerified && idA !== undefined && idA === idB && (a.authInfo.token || '') === (b.authInfo.token || '');
}

/** Whether two auth infos may name one user of a page: the same one, or nobody who is signed in. */
function mayBeSameUser(a: Partial<AuthInfo>, b: Partial<AuthInfo>): boolean {
  const [userA, userB] = [pageUserOf(a), pageUserOf(b)];
  return userA.subject === userB.subject && !differ(userA.issuer, userB.issuer) && !differ(tenantOf(a), tenantOf(b));
}

/** The issuers that in-process entry points name for a user whose own they are not told, the WebMCP plugin's last. */
const UNTOLD_ISSUERS = ['direct', 'webmcp'];

/**
 * The user an auth info names, without what an in-process entry point fills in for one it is not told: the issuer, and
 * for a user who is not signed in the subject `direct` or an anonymous one.
 */
function pageUserOf(authInfo: Partial<AuthInfo>): { subject?: string; issuer?: string } {
  const issuer = entryPointIssuerOf(authInfo);
  return {
    subject: isSignedOut(authInfo) ? undefined : subjectOf(authInfo),
    issuer: issuer && UNTOLD_ISSUERS.includes(issuer) ? undefined : issuer,
  };
}

/** Whether an auth info names an anonymous caller, or has only the subject `direct` an in-process entry point fills in. */
function isSignedOut(authInfo: Partial<AuthInfo>): boolean {
  const subject = subjectOf(authInfo);
  return subject === ANONYMOUS || subject === 'direct';
}

/** The issuer an entry point names itself, without the scope's sign-in, which a server with several adds. */
function entryPointIssuerOf(authInfo: Partial<AuthInfo>): string | undefined {
  return issuerOf({ ...authInfo, extra: { ...authInfo.extra, signInIssuer: undefined } });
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
  return subjectA !== subjectB || differ(issuerOf(a), issuerOf(b)) || differ(tenantOf(a), tenantOf(b));
}

/** The issuer that named a caller's subject, `''` for a token that names none, or undefined when it is not known. */
function issuerOf(authInfo: Partial<AuthInfo> | undefined): string | undefined {
  return normalizeIssuer(resolveIssuer(authInfo)) || principalIssuerOf(authInfo);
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
  return a !== undefined && b !== undefined && a !== b;
}
