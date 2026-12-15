import type { JWTPayload, JWTVerifyOptions, KeyObject } from 'jose';

import { noopAuthLogger, type AuthLogger } from '../../common/auth-logger.interface';
import { loadJose } from '../../jwks/jose.loader';
import { WAG_PROFILE } from '../assertion-grants.constants';
import {
  ASSERTION_SIGNING_ALGORITHMS,
  checkAssertionHeader,
  type AssertionHeaderRefusal,
} from '../assertion-grants.header';
import { assertionGrantCacheKey, findAssertionGrantEntry } from '../assertion-grants.lookup';
import type { AssertionGrantEntryFields } from '../assertion-grants.types';
import { wagAudienceRefusal, wagIdentifierRefusal, wagMatches, wagTenantFor, wagTimeRefusal } from './wag.claims';
import type { WagEntryContext } from './wag.config';
import { WAG_CLOCK_TOLERANCE_SECONDS, WAG_DEFAULT_MAX_ASSERTION_LIFETIME_SECONDS, WAG_JWT_TYPE } from './wag.constants';
import { WagKeySource, type WagKeySourceDeps } from './wag.keys';
import { WagError, type WagRefusal } from './wag.refusals';
import { wagAudTenantActivates } from './wag.registry.record';
import type { WagActivationRule } from './wag.registry.types';
import type { WagGrantEntry } from './wag.types';

type Claims = Readonly<Record<string, unknown>>;

/**
 * Whether an entry may issue tokens now; stored entries can be pending or disabled.
 * @experimental
 */
export type WagEntryStatus = 'active' | 'pending' | 'disabled';

/**
 * The claims of a verified Workload Authorization Grant.
 * @experimental
 */
export interface WagClaims extends JWTPayload {
  iss: string;
  sub: string;
  jti: string;
  exp: number;
  iat: number;
  scope?: string;
}

/**
 * A verified Workload Authorization Grant, the entry whose keys verified it, and the token's tenant.
 * @experimental
 */
export interface WagVerification {
  entry: WagGrantEntry;
  claims: WagClaims;
  tenant: string | undefined;
  /** Milliseconds spent getting the entry's keys (a fetch, or a cached set). */
  keyFetchMs: number;
}

/**
 * The stored entries the verifier looks up next to the static ones, with their status and activation rule.
 * @experimental
 */
export interface WagVerifierRegistry {
  /** The stored entries on an issuer, of any status. */
  entriesFor(issuer: string): Promise<readonly WagGrantEntry[]>;
  statusOf(entry: WagGrantEntry): WagEntryStatus;
  /** The `aud_tenant` rule of a stored entry with an activation value. */
  activationOf(entry: WagGrantEntry): WagActivationRule | undefined;
  /** Activate a pending entry for a grant that passed every check; false when it stays pending. */
  activate(entry: WagGrantEntry, grantSubject: string): Promise<boolean>;
}

/**
 * What the verifier reads: every `auth.assertionGrants` entry, of which it uses the `wag` ones.
 * @experimental
 */
export interface WagVerifierOptions {
  issuers: readonly AssertionGrantEntryFields[];
  /** The status of an entry, read before the key fetch and again after it; every entry is active when unset. */
  entryStatus?: (entry: WagGrantEntry) => WagEntryStatus;
  /** Stored entries, looked up on the grant's issuer through the same lookup as `issuers`. */
  registry?: WagVerifierRegistry;
  logger?: AuthLogger;
  /** Where the entries come from and where the server runs. */
  context?: WagEntryContext;
}

/**
 * A grant to verify, and the one audience it may name.
 * @experimental
 */
export interface WagCheck {
  /** The grant (the request's `assertion`). */
  assertion: string;
  /** This server's pinned issuer: the one value the grant's `aud` may hold. */
  audience: string;
}

/**
 * The network pieces and clock the verifier uses; replaced in tests only.
 * @experimental
 */
export type WagVerifierDeps = WagKeySourceDeps;

/**
 * Verifies Workload Authorization Grants under the one `wag` entry each matches, with that entry's keys only.
 * @experimental
 */
export class WagVerifier {
  private readonly keySources = new Map<string, { entryId: string; source: WagKeySource }>();
  private readonly logger: AuthLogger;
  private readonly now: () => number;

  constructor(
    private readonly options: WagVerifierOptions,
    private readonly deps: WagVerifierDeps = {},
  ) {
    this.logger = options.logger ?? noopAuthLogger;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Run the checks in order and return the grant's entry, claims and tenant; the `jti` is not claimed here.
   * @throws WagError naming the check that refused the grant
   */
  async verify(check: WagCheck): Promise<WagVerification> {
    const { assertion } = check;
    // 1-2: size, then the header, before any lookup or fetch
    const headerCheck = await checkAssertionHeader(assertion);
    if ('refusal' in headerCheck) throw new WagError(refusalOfHeader(headerCheck.refusal));
    if (headerCheck.header.profile !== WAG_PROFILE) throw new WagError('wrong_type');

    // 3: the one entry the unverified claims reach
    const jose = await loadJose();
    let unverified: JWTPayload;
    try {
      unverified = jose.decodeJwt(assertion);
    } catch {
      throw new WagError('malformed');
    }
    const { candidates, disabled } = await this.candidatesFor(unverified['iss']);
    const found = this.entryFor(unverified, candidates, disabled);
    const timing = { keyFetchMs: 0 };
    try {
      return await this.verifyUnder(found, candidates, check, timing, unverified);
    } catch (error) {
      const refusal = toWagError(error);
      refusal.entryId = found.entry.id;
      refusal.keyFetchMs = timing.keyFetchMs;
      throw refusal;
    }
  }

  /** Drop the key sets and metadata cached for these entries; their next grant fetches them again. */
  dropEntryKeys(entryIds: readonly string[]): void {
    for (const [cacheKey, cached] of this.keySources) {
      if (entryIds.includes(cached.entryId)) this.keySources.delete(cacheKey);
    }
  }

  /** The static entries and the stored entries on the grant's issuer; disabled stored entries apart, matched last. */
  private async candidatesFor(
    iss: unknown,
  ): Promise<{ candidates: readonly AssertionGrantEntryFields[]; disabled: readonly AssertionGrantEntryFields[] }> {
    const { registry, issuers } = this.options;
    if (!registry || typeof iss !== 'string') return { candidates: issuers, disabled: [] };
    const stored = await registry.entriesFor(iss);
    if (stored.length === 0) return { candidates: issuers, disabled: [] };
    const disabled = stored.filter((entry) => registry.statusOf(entry as WagGrantEntry) === 'disabled');
    const live = stored.filter((entry) => !disabled.includes(entry));
    return { candidates: [...issuers, ...live], disabled };
  }

  private statusOf(entry: WagGrantEntry): WagEntryStatus {
    return this.options.registry?.statusOf(entry) ?? this.options.entryStatus?.(entry) ?? 'active';
  }

  /** Checks 3 (status) to 10 for the entry the unverified claims reached. */
  private async verifyUnder(
    found: { entry: WagGrantEntry; position: number },
    candidates: readonly AssertionGrantEntryFields[],
    check: WagCheck,
    timing: { keyFetchMs: number },
    unverified: Claims,
  ): Promise<WagVerification> {
    const status = this.statusOf(found.entry);
    const activation = this.options.registry?.activationOf(found.entry);
    if (status === 'disabled') throw new WagError('entry_disabled');
    // A pending entry fetches no keys unless the grant carries its activation value; the full check follows
    if (
      status === 'pending' &&
      (activation === undefined || !wagAudTenantActivates(activation, unverified['aud_tenant']))
    ) {
      throw new WagError('entry_pending');
    }

    // 4-5: the signature under that entry's keys only, and the registered claims
    const payload = await this.verifySignature(check.assertion, found.entry, found.position, timing);

    // 6: the verified claims reach the same entry, not disabled or made pending while its keys were fetched
    if (this.entryFor(payload, candidates).entry !== found.entry) throw new WagError('untrusted_issuer');
    this.refuseChangedDuringFetch(found.entry, status);

    // 7-10: audience, times, identifiers and tenant
    const lifetime = found.entry.maxAssertionLifetimeSeconds ?? WAG_DEFAULT_MAX_ASSERTION_LIFETIME_SECONDS;
    const now = Math.floor(this.now() / 1000);
    const refusal =
      wagAudienceRefusal(payload['aud'], check.audience) ??
      wagTimeRefusal(payload, { now, maxAssertionLifetimeSeconds: lifetime }) ??
      wagIdentifierRefusal(payload);
    if (refusal) throw new WagError(refusal);
    const tenant = wagTenantFor(found.entry, payload);
    if ('refusal' in tenant) throw new WagError(tenant.refusal);
    await this.checkActivation(found.entry, status, activation, payload);
    return {
      entry: found.entry,
      claims: payload as WagClaims,
      tenant: tenant.tenant,
      keyFetchMs: timing.keyFetchMs,
    };
  }

  /** Refuse an entry disabled, or made pending, while its keys were fetched; a pending one may still activate. */
  private refuseChangedDuringFetch(entry: WagGrantEntry, statusBefore: WagEntryStatus): void {
    const statusAfter = this.statusOf(entry);
    if (statusAfter === 'disabled') throw new WagError('entry_disabled');
    if (statusAfter === 'pending' && statusBefore !== 'pending') throw new WagError('entry_pending');
  }

  /** A pending entry activates on a grant carrying its value; one activated so keeps requiring that `aud_tenant`. */
  private async checkActivation(
    entry: WagGrantEntry,
    status: WagEntryStatus,
    activation: WagActivationRule | undefined,
    payload: Claims,
  ): Promise<void> {
    if (activation === undefined) return;
    const carriesValue = wagAudTenantActivates(activation, payload['aud_tenant']);
    if (status === 'pending') {
      if (!carriesValue) throw new WagError('entry_pending');
      const activated = await this.options.registry?.activate(entry, String(payload['sub']));
      if (activated !== true) throw new WagError('entry_pending');
      return;
    }
    if (activation.required && !carriesValue) throw new WagError('wrong_aud_tenant');
  }

  private entryFor(
    claims: Claims,
    candidates: readonly AssertionGrantEntryFields[],
    disabled: readonly AssertionGrantEntryFields[] = [],
  ): { entry: WagGrantEntry; position: number } {
    const found = findAssertionGrantEntry(candidates, WAG_PROFILE, claims, matchesWagEntry);
    if ('refusal' in found) {
      // A grant only a disabled stored entry matches is told so; a disabled entry never takes a live one's grants
      if (found.refusal === 'untrusted_issuer' && disabled.length > 0) {
        const reached = findAssertionGrantEntry(disabled, WAG_PROFILE, claims, matchesWagEntry);
        if (!('refusal' in reached)) throw new WagError('entry_disabled');
      }
      if (found.refusal === 'ambiguous_entry') {
        this.logger.error('A workload authorization grant matched more than one wag entry; refusing it');
      }
      throw new WagError(found.refusal);
    }
    return { entry: found.entry as WagGrantEntry, position: found.position };
  }

  private async verifySignature(
    assertion: string,
    entry: WagGrantEntry,
    position: number,
    timing: { keyFetchMs: number },
  ): Promise<Claims> {
    const jose = await loadJose();
    const keys = this.keysOf(entry, position);
    const getKey: typeof keys.getKey = async (header, token) => {
      const started = Date.now();
      try {
        return await keys.getKey(header, token);
      } finally {
        timing.keyFetchMs += Date.now() - started;
      }
    };
    const options: JWTVerifyOptions = {
      algorithms: [...ASSERTION_SIGNING_ALGORITHMS],
      typ: WAG_JWT_TYPE,
      issuer: entry.issuer,
      requiredClaims: ['exp', 'iat', 'jti', 'sub', 'aud'],
      clockTolerance: WAG_CLOCK_TOLERANCE_SECONDS,
      maxTokenAge: entry.maxAssertionLifetimeSeconds ?? WAG_DEFAULT_MAX_ASSERTION_LIFETIME_SECONDS,
      currentDate: new Date(this.now()),
    };
    try {
      const { payload } = await jose.jwtVerify(assertion, getKey, options);
      return payload;
    } catch (error) {
      if (isMultipleMatchingKeys(error)) return this.verifyWithEach(assertion, error, options);
      throw toWagError(error);
    }
  }

  /** With no `kid` and several fitting keys, the grant is verified under each in turn. */
  private async verifyWithEach(
    assertion: string,
    candidates: AsyncIterable<CryptoKey | KeyObject>,
    options: JWTVerifyOptions,
  ): Promise<Claims> {
    const jose = await loadJose();
    for await (const key of candidates) {
      try {
        const { payload } = await jose.jwtVerify(assertion, key, options);
        return payload;
      } catch (error) {
        if ((error as { code?: unknown }).code !== 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED') throw toWagError(error);
      }
    }
    throw new WagError('invalid_signature');
  }

  private keysOf(entry: WagGrantEntry, position: number): WagKeySource {
    const cacheKey = assertionGrantCacheKey(entry, position);
    const cached = this.keySources.get(cacheKey);
    if (cached) return cached.source;
    // A stored entry (one with a version) never fetches over http or from a loopback host
    const stored = entry.version !== undefined || this.options.context?.stored === true;
    const source = new WagKeySource(entry, { ...this.options.context, stored }, this.deps);
    this.keySources.set(cacheKey, { entryId: entry.id, source });
    return source;
  }
}

function matchesWagEntry(entry: AssertionGrantEntryFields, claims: Claims): boolean {
  return wagMatches((entry as WagGrantEntry).match, claims);
}

function isMultipleMatchingKeys(error: unknown): error is Error & AsyncIterable<CryptoKey | KeyObject> {
  return (error as { code?: unknown }).code === 'ERR_JWKS_MULTIPLE_MATCHING_KEYS';
}

function refusalOfHeader(refusal: AssertionHeaderRefusal): WagRefusal {
  if (refusal === 'untyped') return 'wrong_type';
  if (refusal === 'unsupported_algorithm') return 'alg_not_allowed';
  return 'malformed';
}

/** The refusal a `jwtVerify` failure stands for. */
function toWagError(error: unknown): WagError {
  if (error instanceof WagError) return error;
  return new WagError(refusalOfJose(error), { cause: error });
}

function refusalOfJose(error: unknown): WagRefusal {
  const { code, claim, reason } = error as { code?: unknown; claim?: unknown; reason?: unknown };
  switch (code) {
    case 'ERR_JWT_EXPIRED':
      return claim === 'iat' ? 'lifetime_exceeded' : 'expired';
    case 'ERR_JWT_CLAIM_VALIDATION_FAILED':
      return refusalOfClaim(claim, reason);
    case 'ERR_JOSE_ALG_NOT_ALLOWED':
      return 'alg_not_allowed';
    case 'ERR_JWS_INVALID':
    case 'ERR_JWT_INVALID':
      return 'malformed';
    default:
      return 'invalid_signature';
  }
}

function refusalOfClaim(claim: unknown, reason: unknown): WagRefusal {
  if (claim === 'typ') return 'wrong_type';
  if (claim === 'iss') return 'untrusted_issuer';
  if (reason === 'missing') return 'missing_claim';
  if (claim === 'nbf' && reason === 'check_failed') return 'not_yet_valid';
  if (claim === 'iat' && reason === 'check_failed') return 'iat_in_future';
  return 'invalid_claim';
}
