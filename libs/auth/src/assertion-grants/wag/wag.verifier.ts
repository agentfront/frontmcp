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
 * What the verifier reads: every `auth.assertionGrants` entry, of which it uses the `wag` ones.
 * @experimental
 */
export interface WagVerifierOptions {
  issuers: readonly AssertionGrantEntryFields[];
  /** The status of an entry, read before the key fetch and again after it; every entry is active when unset. */
  entryStatus?: (entry: WagGrantEntry) => WagEntryStatus;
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
  private readonly keySources = new Map<string, WagKeySource>();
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
    const found = this.entryFor(unverified);
    const timing = { keyFetchMs: 0 };
    try {
      return await this.verifyUnder(found, check, timing);
    } catch (error) {
      const refusal = toWagError(error);
      refusal.entryId = found.entry.id;
      refusal.keyFetchMs = timing.keyFetchMs;
      throw refusal;
    }
  }

  /** Checks 3 (status) to 10 for the entry the unverified claims reached. */
  private async verifyUnder(
    found: { entry: WagGrantEntry; position: number },
    check: WagCheck,
    timing: { keyFetchMs: number },
  ): Promise<WagVerification> {
    this.refuseUnlessActive(found.entry);

    // 4-5: the signature under that entry's keys only, and the registered claims
    const payload = await this.verifySignature(check.assertion, found.entry, found.position, timing);

    // 6: the verified claims reach the same entry, still active after the key fetch
    if (this.entryFor(payload).entry !== found.entry) throw new WagError('untrusted_issuer');
    this.refuseUnlessActive(found.entry);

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
    return {
      entry: found.entry,
      claims: payload as WagClaims,
      tenant: tenant.tenant,
      keyFetchMs: timing.keyFetchMs,
    };
  }

  /** Refuse an entry that may not take grants now; read before the key fetch and again after it. */
  private refuseUnlessActive(entry: WagGrantEntry): void {
    const status = this.options.entryStatus?.(entry) ?? 'active';
    if (status === 'disabled') throw new WagError('entry_disabled');
    if (status === 'pending') throw new WagError('entry_pending');
  }

  private entryFor(claims: Claims): { entry: WagGrantEntry; position: number } {
    const found = findAssertionGrantEntry(this.options.issuers, WAG_PROFILE, claims, matchesWagEntry);
    if ('refusal' in found) {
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
    let source = this.keySources.get(cacheKey);
    if (!source) {
      source = new WagKeySource(entry, this.options.context, this.deps);
      this.keySources.set(cacheKey, source);
    }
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
