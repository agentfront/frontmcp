import { isAnonymousSubject, isAuthPrincipal, tenantOf } from '@frontmcp/auth';
import {
  ConcurrencyLimitError,
  GuardStorageUnavailableError,
  type ConcurrencyConfig,
  type GuardManager,
  type PartitionKey,
  type PartitionKeyContext,
  type SemaphoreTicket,
} from '@frontmcp/guard';

import { principalScopeIdentity } from '../../auth/session-scope-identity';
import type { ScopeEntry } from '../entries/scope.entry';
import { FlowControl } from '../interfaces/flow.interface';
import { httpRespond, type HttpOutput } from '../schemas/http-output.schema';
import { countsUnauthenticatedByIp, partitionsByVerifiedCaller } from './unauthenticated-throttle.utils';

/** The body a non-JSON-RPC route answers when `throttle.ipFilter` rejects the caller. */
export const IP_FILTER_REJECTION_BODY = { error: 'forbidden', message: 'Client IP rejected by ipFilter' } as const;

/** Answer 403 from the `checkIpFilter` stage every HTTP-facing flow starts with (GHSA-hwfp-xv2f-fr8g). */
export function enforceIpFilter(
  scope: Pick<ScopeEntry, 'rateLimitManager' | 'logger'>,
  clientIp: string | undefined,
  buildRejection: () => HttpOutput = () => httpRespond.forbidden({ body: { ...IP_FILTER_REJECTION_BODY } }),
): void {
  const result = scope.rateLimitManager?.checkIpFilter(clientIp);
  if (!result || result.allowed) return;

  scope.logger.warn('request rejected by ipFilter', { reason: result.reason, hasClientIp: clientIp !== undefined });
  FlowControl.respond(buildRejection());
}

/**
 * Context-store key the `http:request` flow sets once it has checked `throttle.global`
 * for a request, so the tool and agent flows don't count the same request again.
 */
export const GLOBAL_RATE_LIMIT_CHECKED = Symbol.for('frontmcp:guard:global-rate-limit-checked');

/**
 * The request identity a guard partition is resolved from.
 */
export interface PartitionSource {
  sessionId: string;
  /** The session the server verified for the request (`FrontMcpContext.verifiedSessionId`). */
  verifiedSessionId?: string;
  metadata?: { clientIp?: string };
  authInfo?: {
    clientId?: unknown;
    sessionId?: unknown;
    extra?: { sessionId?: unknown; tenant?: unknown; principal?: unknown; principalIssuer?: unknown };
  };
}

/** The forms `principalScopeIdentity()` names a caller with; an own-issuer subject starting so is named by it too. */
const PRINCIPAL_IDENTITY_PREFIXES = ['principal:', 'issuer-principal:', 'tenant-principal:'];

/** The user a partition counts: the subject for the server's own issuer, else issuer and subject. */
function partitionUserId(subject: string, principalIssuer: unknown): string {
  const issuer = typeof principalIssuer === 'string' && principalIssuer !== '' ? principalIssuer : undefined;
  const spelledLikePrincipal = PRINCIPAL_IDENTITY_PREFIXES.some((prefix) => subject.startsWith(prefix));
  if (issuer === undefined && !spelledLikePrincipal) return subject;
  const extra = issuer === undefined ? {} : { principalIssuer: issuer };
  return principalScopeIdentity({ clientId: subject, extra }) ?? subject;
}

/**
 * The guard partition context for a request.
 *
 * Only a session the server verified is a partition: the client picks the `mcp-session-id`
 * it sends, and a request without one gets a per-request placeholder (`anon:…`), so keying on
 * either would give each request a fresh budget. Other requests fall back to the signed-in
 * user, or to one shared `anonymous` partition. An anonymous subject is never a user id. A user of another issuer
 * than the server's own is `issuer-principal:<issuer>:<sub>`, since its subject is unique only within that issuer.
 * The caller's tenant (`auth.tenant`) is given when its token names one, and the grant entry when this server issued
 * it a workload token.
 */
export function buildPartitionContext(source: PartitionSource | undefined): PartitionKeyContext | undefined {
  if (!source) return undefined;
  const clientId = source.authInfo?.clientId;
  const userId = isAnonymousSubject(clientId)
    ? undefined
    : partitionUserId(String(clientId), source.authInfo?.extra?.principalIssuer);
  const callerKey = userId ? `user:${userId}` : 'anonymous';
  const tenant = tenantOf(source.authInfo);
  const grantEntry = grantEntryOf(source.authInfo?.extra?.principal);
  return {
    sessionId: verifiedSessionOf(source) ?? callerKey,
    clientIp: source.metadata?.clientIp,
    userId,
    ...(tenant !== undefined && { tenant }),
    ...(grantEntry !== undefined && { grantEntry }),
  };
}

/** The `auth.assertionGrants` entry of a workload principal session verification resolved. */
function grantEntryOf(principal: unknown): string | undefined {
  if (!isAuthPrincipal(principal)) return undefined;
  const entry = principal.workload?.entry;
  return typeof entry === 'string' && entry !== '' ? entry : undefined;
}

/**
 * The request's verified session: the request context's own rule when the source is one (it also
 * covers a legacy SSE session, whose id arrives in `?sessionId=`), else a session id the auth info
 * confirms for the id the request runs under.
 */
function verifiedSessionOf(source: PartitionSource): string | undefined {
  if ('verifiedSessionId' in source) return source.verifiedSessionId;
  const confirmed = source.authInfo?.sessionId ?? source.authInfo?.extra?.sessionId;
  return confirmed === source.sessionId ? source.sessionId : undefined;
}

/**
 * Whether a partition is keyed on the caller's identity, which is known only once the
 * request is authorized.
 */
export function partitionsByIdentity(partitionBy: PartitionKey | undefined): boolean {
  return (
    partitionBy === 'session' ||
    partitionBy === 'userId' ||
    partitionBy === 'tenant' ||
    partitionBy === 'caller' ||
    partitionBy === 'grantEntry' ||
    typeof partitionBy === 'function'
  );
}

/**
 * `throttle.global` for the HTTP flows that serve no MCP request (OAuth, discovery, skills, `@HttpRoute`s), from the
 * `acquireQuota` stage each starts with. They run before any caller is verified, so a `'session'`, `'userId'`
 * or `'tenant'` limit does not count them, unless `unauthenticated: 'ip'` counts them under the client IP; any other
 * limit does, a function partition resolved with the request's IP and no verified identity, and answers 429 once
 * reached. With `callerVerified`, called once the flow verified its caller (a bearer `@HttpRoute`), every limit
 * counts the request under that caller; with `unauthenticated: 'ip'`, a caller without a user under its client IP.
 */
export async function enforceGlobalRateLimit(
  scope: Pick<ScopeEntry, 'rateLimitManager'>,
  context: (PartitionSource & { set(key: symbol, value: boolean): void }) | undefined,
  options: { callerVerified?: boolean } = {},
): Promise<void> {
  const manager = scope.rateLimitManager;
  const globalConfig = manager?.config?.global;
  const partitionBy = globalConfig?.partitionBy;
  if (!manager || !globalConfig) return;
  const unverified = !options.callerVerified && partitionsByVerifiedCaller(partitionBy);
  if (unverified && !countsUnauthenticatedByIp(globalConfig)) return;
  let result: Awaited<ReturnType<typeof manager.checkGlobalRateLimit>>;
  try {
    const partition = buildPartitionContext(context);
    // `unauthenticated: 'ip'`: a verified caller without a user (`allowAnonymous`) counts under its IP, as on MCP
    const byIp = unverified || (countsUnauthenticatedByIp(globalConfig) && partition?.userId === undefined);
    result = byIp
      ? await manager.checkUnauthenticatedRateLimit(partition?.clientIp)
      : await manager.checkGlobalRateLimit(partition);
  } catch (error) {
    // Rate limits fail closed: an unreachable store refuses with the guard's 503, as `http:request` does.
    if (!(error instanceof GuardStorageUnavailableError)) throw error;
    FlowControl.respond(
      httpRespond.json(
        {
          error: 'service_unavailable',
          message: 'Service temporarily unavailable: the rate-limit store cannot be reached',
          code: error.code,
        },
        { status: error.statusCode, headers: { 'Retry-After': '1' } },
      ),
    );
  }
  context?.set(GLOBAL_RATE_LIMIT_CHECKED, true);
  if (result.allowed) return;
  const retryAfter = Math.ceil((result.retryAfterMs ?? 60_000) / 1000);
  FlowControl.respond(
    httpRespond.json(
      { error: 'rate_limited', message: `Rate limit exceeded. Retry after ${retryAfter} seconds` },
      { status: 429, headers: { 'Retry-After': String(retryAfter) } },
    ),
  );
}

/**
 * Take a slot from `throttle.globalConcurrency` and from the entity's own limit (its
 * `concurrency`, else `throttle.defaultConcurrency`). A nested call (`skipGlobal`) runs inside
 * its caller's global slot, so it takes only its own.
 *
 * @returns One ticket that releases every slot taken, or undefined when no limit applies
 * @throws ConcurrencyLimitError when a limit is full, QueueTimeoutError when queueing timed out
 */
export async function acquireConcurrencySlots(
  manager: GuardManager,
  entityName: string,
  entityConfig: ConcurrencyConfig | undefined,
  partitionContext: PartitionKeyContext | undefined,
  options: { skipGlobal?: boolean } = {},
): Promise<SemaphoreTicket | undefined> {
  const globalConfig = options.skipGlobal ? undefined : manager.config.globalConcurrency;
  const globalTicket = globalConfig ? await manager.acquireGlobalSemaphore(partitionContext) : null;
  if (globalConfig && !globalTicket) {
    throw new ConcurrencyLimitError('global', globalConfig.maxConcurrent);
  }

  const config = entityConfig ?? manager.config.defaultConcurrency;
  if (!config) return globalTicket ?? undefined;

  let entityTicket: SemaphoreTicket | null;
  try {
    entityTicket = await manager.acquireSemaphore(entityName, config, partitionContext);
  } catch (error) {
    await globalTicket?.release();
    throw error;
  }
  if (!entityTicket) {
    await globalTicket?.release();
    throw new ConcurrencyLimitError(entityName, config.maxConcurrent);
  }
  if (!globalTicket) return entityTicket;

  const heldEntityTicket = entityTicket;
  return {
    ticket: heldEntityTicket.ticket,
    release: async () => {
      try {
        await heldEntityTicket.release();
      } finally {
        await globalTicket.release();
      }
    },
  };
}
