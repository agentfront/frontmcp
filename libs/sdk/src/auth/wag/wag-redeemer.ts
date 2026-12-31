import {
  admitWagAgent,
  admitWagAgentWithoutLock,
  claimWagKey,
  parseWagScope,
  runWagPolicy,
  WAG_CLOCK_TOLERANCE_SECONDS,
  WAG_DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  WAG_DEFAULT_RATE_LIMIT_WINDOW_MS,
  wagAccessTokenClaims,
  WagError,
  wagErrorResponse,
  wagGrantedScopes,
  wagGrantScope,
  wagJtiStorageKey,
  wagLogValue,
  wagProofMatches,
  wagReplayKey,
  wagReplayTtlSeconds,
  wagResourceListed,
  WagVerifier,
  type AssertionGrantsOptions,
  type WagAgentAdmission,
  type WagClaims,
  type WagEndpointRefusal,
  type WagErrorResponse,
  type WagGrantEntry,
  type WagStore,
  type WagVerification,
  type WagVerifierDeps,
  type WagVerifierRegistry,
} from '@frontmcp/auth';
import { decodeJwtPayloadSafe } from '@frontmcp/auth/schemas';
import { GuardStorageUnavailableError, type GuardManager } from '@frontmcp/guard';
import { randomUUID } from '@frontmcp/utils';

import { resourceUriMatches, type FrontMcpLogger } from '../../common';
import { defaultWagTracer, WAG_SPAN_STATUS_ERROR, type WagSpan, type WagTracer } from './wag-telemetry';

/**
 * A WAG token request, its `resource` already checked against this server's canonical resource.
 * @experimental
 */
export interface WagRedemptionRequest {
  /** The grant (the request's `assertion`). */
  assertion: string;
  /** The request's raw `scope`. */
  scope?: string;
  /** The request's `resource`. */
  resource: string;
  /** This server's canonical resource: the token's `aud`. */
  audience: string;
  /** This server's pinned issuer: the grant's `aud` and the token's `iss`. */
  issuer: string;
  /** The thumbprint of the DPoP key the request proved. */
  dpopJkt?: string;
}

/**
 * A WAG token response (no refresh token, `scope` always present).
 * @experimental
 */
export interface WagTokenResponse {
  access_token: string;
  token_type: 'Bearer' | 'DPoP';
  expires_in: number;
  scope: string;
}

/**
 * A redemption's outcome: a token, or a refusal as the token endpoint answers it.
 * @experimental
 */
export type WagRedemptionResult = { token: WagTokenResponse } | { refusal: WagErrorResponse };

/**
 * What a redeemer reads from the server's options.
 * @experimental
 */
export interface WagRedeemerOptions {
  grants: AssertionGrantsOptions;
  /** `allowedScopes`; unset sets no limit for WAG. */
  allowedScopes?: readonly string[];
  /** The claim the token's tenant is written to (a string `auth.tenant`, else `assertionGrants.tenantClaim`). */
  tenantClaim?: string;
  /** Whether incremental authorization is on, so tokens carry `authorized_apps`. */
  incrementalAuth: boolean;
}

/**
 * The pieces a redeemer uses; the store and limiter are built once the server's storage is known.
 * @experimental
 */
export interface WagRedeemerDeps {
  logger: FrontMcpLogger;
  /** The replay record store; never falls back to memory on a failure. */
  store: () => Promise<WagStore>;
  /** Where agents are admitted and counted; `store` when left out. */
  agentStore?: () => Promise<WagStore | undefined>;
  /** With replay in memory: the shared token storage without conditional writes that admits agents, without a lock. */
  sharedAgentStore?: () => Promise<WagStore | undefined>;
  /** The rate limiter of the per-entry budgets. */
  limiter: () => Promise<GuardManager>;
  /** Signs an access token's claims with this server's keys. */
  sign: (claims: Record<string, unknown>) => Promise<string>;
  /** The issuing-server claim of this server's tokens. */
  issuingServer: Readonly<Record<string, unknown>>;
  now?: () => number;
  tracer?: WagTracer;
  verifierDeps?: WagVerifierDeps;
  /** The stored entries (`auth.assertionGrants.registry`), looked up next to the static ones. */
  registry?: WagVerifierRegistry;
}

/** What one audit line and span record of a redemption. */
interface WagAuditRecord {
  entry?: string;
  iss?: string;
  sub?: string;
  jtiSha256?: string;
  outcome: 'accepted' | 'refused';
  reason?: WagEndpointRefusal;
  scopes?: readonly string[];
  resource: string;
  keyFetchMs?: number;
}

/** A refusal reason on its way to the response, with the cause the server log names. */
class WagRefusalError extends Error {
  readonly retryAfterSeconds: number | undefined;

  constructor(
    readonly reason: WagEndpointRefusal,
    options: { cause?: unknown; retryAfterSeconds?: number } = {},
  ) {
    super(`WAG redemption refused: ${reason}`, { cause: options.cause });
    this.name = 'WagRefusalError';
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

/**
 * Redeems Workload Authorization Grants at the token endpoint: verify, check, claim the `jti`, and sign the token.
 * A grant is used once its `jti` is claimed, so after a lost response the platform retries with a new grant.
 * @experimental
 */
export class WagRedeemer {
  private readonly verifier: WagVerifier;
  private readonly registry: WagVerifierRegistry | undefined;
  private readonly now: () => number;
  private readonly tracer: WagTracer;

  constructor(
    private readonly options: WagRedeemerOptions,
    private readonly deps: WagRedeemerDeps,
  ) {
    this.now = deps.now ?? Date.now;
    this.tracer = deps.tracer ?? defaultWagTracer();
    this.registry = deps.registry === undefined ? undefined : storageFailuresRefused(deps.registry);
    this.verifier = new WagVerifier(
      {
        issuers: options.grants.issuers,
        logger: deps.logger,
        ...(this.registry !== undefined && { registry: this.registry }),
      },
      { now: this.now, ...deps.verifierDeps },
    );
  }

  /** Drop the key sets and metadata cached for entries that changed or went. */
  dropEntryKeys(entryIds: readonly string[]): void {
    this.verifier.dropEntryKeys(entryIds);
  }

  /** Redeem one grant; every refusal is answered, logged once and traced. */
  async redeem(request: WagRedemptionRequest): Promise<WagRedemptionResult> {
    const span = this.tracer.startSpan('frontmcp.auth.wag.redeem');
    const audit: WagAuditRecord = { outcome: 'refused', resource: request.resource, ...unverifiedAuditFields(request) };
    try {
      const token = await this.redeemVerified(request, audit);
      audit.outcome = 'accepted';
      return { token };
    } catch (error) {
      if (!(error instanceof WagRefusalError)) throw error;
      audit.reason = error.reason;
      return { refusal: this.respond(error) };
    } finally {
      this.record(audit, span);
    }
  }

  private async redeemVerified(request: WagRedemptionRequest, audit: WagAuditRecord): Promise<WagTokenResponse> {
    const verified = await this.verify(request, audit);
    const { entry, claims } = verified;
    audit.entry = entry.id;
    audit.iss = claims.iss;
    audit.sub = claims.sub;
    audit.jtiSha256 = wagJtiStorageKey(claims.jti);
    audit.keyFetchMs = verified.keyFetchMs;

    // The entry's budget counts every request whose grant signature verified
    await this.checkEntryRate(entry);
    if (!wagResourceListed(entry, request.resource, resourceUriMatches)) {
      throw new WagRefusalError('resource_not_listed');
    }
    if (!wagProofMatches(claims, request.dpopJkt)) throw new WagRefusalError('proof_mismatch');

    const grantScope = wagGrantScope(claims);
    if ('refusal' in grantScope) throw new WagRefusalError(grantScope.refusal);
    const requested = parseWagScope(request.scope);
    const policy = await runWagPolicy(entry.policy, {
      claims,
      entry: { id: entry.id, issuer: entry.issuer, ...(verified.tenant !== undefined && { tenant: verified.tenant }) },
      requestedScopes: requested ?? [],
      resource: request.resource,
    });
    if ('refusal' in policy) {
      throw new WagRefusalError(policy.refusal, policy.refusal === 'policy_failed' ? { cause: policy.cause } : {});
    }
    const scopes = wagGrantedScopes({
      requested,
      grant: grantScope.scopes,
      entry: entry.scopes,
      allowed: this.options.allowedScopes,
      policy: policy.scopes,
    });
    audit.scopes = scopes;

    this.refuseAfterDeadline(claims);
    const store = await this.storeOrRefuse();
    if (entry.maxAgents !== undefined) await this.admitAgent(store, entry, claims.sub);
    if (verified.activates === true) await this.activate(entry, claims.sub);
    await this.claimJti(store, entry, claims);
    this.refuseAfterDeadline(claims);
    return this.issue(request, verified, scopes);
  }

  /** Refuse a grant once `exp` plus the clock tolerance passed, as the verifier would have. */
  private refuseAfterDeadline(claims: WagClaims): void {
    if (claims.exp + WAG_CLOCK_TOLERANCE_SECONDS <= Math.floor(this.now() / 1000)) {
      throw new WagRefusalError('expired');
    }
  }

  /** Activate the pending entry whose activation value the grant carries, now that every other check passed. */
  private async activate(entry: WagGrantEntry, grantSubject: string): Promise<void> {
    const activated = await this.registry?.activate(entry, grantSubject);
    if (activated !== true) throw new WagRefusalError('entry_pending');
  }

  private async verify(request: WagRedemptionRequest, audit: WagAuditRecord): Promise<WagVerification> {
    try {
      return await this.verifier.verify({ assertion: request.assertion, audience: request.issuer });
    } catch (error) {
      if (!(error instanceof WagError)) throw error;
      audit.entry = error.entryId;
      audit.keyFetchMs = error.keyFetchMs;
      throw new WagRefusalError(error.reason, { cause: error });
    }
  }

  private async checkEntryRate(entry: WagGrantEntry): Promise<void> {
    const limit = entry.rateLimit;
    if (limit === undefined) return;
    let result: Awaited<ReturnType<GuardManager['checkRateLimit']>>;
    try {
      const limiter = await this.deps.limiter();
      result = await limiter.checkRateLimit(
        `oauth:wag:${entry.id}`,
        {
          maxRequests: limit.maxRequests,
          windowMs: limit.windowMs ?? WAG_DEFAULT_RATE_LIMIT_WINDOW_MS,
          partitionBy: 'global',
        },
        { sessionId: 'anonymous' },
      );
    } catch (error) {
      if (error instanceof GuardStorageUnavailableError)
        throw new WagRefusalError('replay_store_failed', { cause: error });
      throw error;
    }
    if (result.allowed) return;
    const retryAfterSeconds = Math.max(1, Math.ceil((result.retryAfterMs ?? 60_000) / 1000));
    throw new WagRefusalError('rate_limited', { retryAfterSeconds });
  }

  private async storeOrRefuse(): Promise<WagStore> {
    try {
      return await this.deps.store();
    } catch (error) {
      throw new WagRefusalError('replay_store_failed', { cause: error });
    }
  }

  private async admitAgent(store: WagStore, entry: WagGrantEntry, sub: string): Promise<void> {
    let admission: WagAgentAdmission;
    const maxAgents = entry.maxAgents ?? Number.POSITIVE_INFINITY;
    try {
      const shared = await this.deps.sharedAgentStore?.();
      admission = shared
        ? await admitWagAgentWithoutLock(shared, entry.id, sub, maxAgents)
        : await admitWagAgent((await this.deps.agentStore?.()) ?? store, entry.id, sub, maxAgents);
    } catch (error) {
      throw new WagRefusalError('replay_store_failed', { cause: error });
    }
    if (admission === 'limit') throw new WagRefusalError('agent_limit');
    // Another request is admitting this agent; the grant is not used yet, so the platform retries it
    if (admission === 'pending') throw new WagRefusalError('agent_pending');
  }

  /** Claim the `jti` once per entry, after every other check and right before signing. */
  private async claimJti(store: WagStore, entry: WagGrantEntry, claims: WagClaims): Promise<void> {
    const ttlSeconds = wagReplayTtlSeconds(claims.exp, Math.floor(this.now() / 1000));
    let claimed: boolean;
    try {
      claimed = await claimWagKey(store, wagReplayKey(entry.id, claims.jti), ttlSeconds);
    } catch (error) {
      throw new WagRefusalError('replay_store_failed', { cause: error });
    }
    if (!claimed) throw new WagRefusalError('replayed');
  }

  private async issue(
    request: WagRedemptionRequest,
    verified: WagVerification,
    scopes: readonly string[],
  ): Promise<WagTokenResponse> {
    const { entry, claims, tenant } = verified;
    const ttlSeconds = entry.accessTokenTtlSeconds ?? WAG_DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
    const { tenantClaim } = this.options;
    const tokenClaims = wagAccessTokenClaims({
      issuer: request.issuer,
      audience: request.audience,
      entry: { id: entry.id, issuer: entry.issuer },
      grantSubject: claims.sub,
      scopes,
      ...(tenant !== undefined && tenantClaim !== undefined && { tenant: { claim: tenantClaim, value: tenant } }),
      ...(request.dpopJkt !== undefined && { dpopJkt: request.dpopJkt }),
      issuingServer: this.deps.issuingServer,
      ...(this.options.incrementalAuth && { authorizedApps: entry.apps ?? [] }),
      issuedAt: Math.floor(this.now() / 1000),
      ttlSeconds,
      jti: randomUUID(),
    });
    const accessToken = await this.deps.sign(tokenClaims);
    return {
      access_token: accessToken,
      token_type: request.dpopJkt === undefined ? 'Bearer' : 'DPoP',
      expires_in: ttlSeconds,
      scope: scopes.join(' '),
    };
  }

  private respond(refusal: WagRefusalError): WagErrorResponse {
    const { errorUri, genericErrors } = this.options.grants;
    const response = wagErrorResponse(refusal.reason, {
      errorUri,
      genericErrors,
      ...(refusal.retryAfterSeconds !== undefined && { retryAfterSeconds: refusal.retryAfterSeconds }),
    });
    if (response.status >= 500 && refusal.reason !== 'agent_pending') {
      this.deps.logger.error(`WAG redemption failed (${refusal.reason}): ${wagLogValue(rootCauseMessage(refusal))}`);
    }
    return response;
  }

  /** One structured audit line and one span per redemption that reached an entry; others are logged at debug. */
  private record(audit: WagAuditRecord, span: WagSpan): void {
    const fields = auditFields(audit);
    for (const [name, value] of Object.entries(fields)) span.setAttribute(`frontmcp.wag.${name}`, value);
    if (audit.outcome === 'refused') span.setStatus({ code: WAG_SPAN_STATUS_ERROR, message: audit.reason });
    span.end();
    if (audit.entry === undefined) {
      this.deps.logger.debug('WAG redemption refused before an entry matched', fields);
      return;
    }
    if (audit.outcome === 'accepted') this.deps.logger.info('WAG redemption', fields);
    else this.deps.logger.warn('WAG redemption', fields);
  }
}

/** The registry with a failed read answered as a storage failure (503), never as an untrusted issuer. */
function storageFailuresRefused(registry: WagVerifierRegistry): WagVerifierRegistry {
  return {
    entriesFor: async (issuer) => {
      try {
        return await registry.entriesFor(issuer);
      } catch (error) {
        throw new WagRefusalError('replay_store_failed', { cause: error });
      }
    },
    statusOf: (entry) => registry.statusOf(entry),
    activationOf: (entry) => registry.activationOf(entry),
    activate: async (entry, grantSubject) => {
      try {
        return await registry.activate(entry, grantSubject);
      } catch (error) {
        throw new WagRefusalError('replay_store_failed', { cause: error });
      }
    },
  };
}

/** The unverified `iss`, `sub` and `jti` hash of a grant, for the audit of a refusal. */
function unverifiedAuditFields(request: WagRedemptionRequest): Partial<WagAuditRecord> {
  const claims = decodeJwtPayloadSafe(request.assertion);
  if (!claims) return {};
  const { iss, sub, jti } = claims;
  return {
    ...(typeof iss === 'string' && { iss }),
    ...(typeof sub === 'string' && { sub }),
    ...(typeof jti === 'string' && { jtiSha256: wagJtiStorageKey(jti) }),
  };
}

/** The audit fields as logged: unverified values JSON-escaped and cut to 256 characters. */
function auditFields(audit: WagAuditRecord): Record<string, string | number | string[]> {
  const fields: Record<string, string | number | string[]> = { outcome: audit.outcome };
  if (audit.entry !== undefined) fields['entry'] = wagLogValue(audit.entry);
  if (audit.iss !== undefined) fields['iss'] = wagLogValue(audit.iss);
  if (audit.sub !== undefined) fields['sub'] = wagLogValue(audit.sub);
  if (audit.jtiSha256 !== undefined) fields['jti_sha256'] = audit.jtiSha256;
  if (audit.reason !== undefined) fields['reason'] = audit.reason;
  if (audit.scopes !== undefined) fields['scopes'] = audit.scopes.map((scope) => wagLogValue(scope));
  fields['resource'] = wagLogValue(audit.resource);
  if (audit.keyFetchMs !== undefined) fields['key_fetch_ms'] = audit.keyFetchMs;
  return fields;
}

/** The message of the innermost cause of an error, at most four levels down. */
function rootCauseMessage(error: Error): string {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth++) {
    if (typeof current !== 'object' || current === null) break;
    const cause = (current as { cause?: unknown }).cause;
    if (cause === undefined) break;
    current = cause;
  }
  if (current instanceof Error) return current.message;
  try {
    return String(current);
  } catch {
    return 'a value with no text form';
  }
}
