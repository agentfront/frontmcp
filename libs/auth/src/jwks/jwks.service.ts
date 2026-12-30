// auth/jwks/jwks.service.ts
import type { LookupAddress } from 'node:dns';

import type { JSONWebKeySet, JWK } from 'jose';

import {
  bytesToHex,
  isEdgeRuntime,
  isProduction,
  isRedirectResponse,
  randomBytes,
  readTextWithLimit,
  rsaVerify,
} from '@frontmcp/utils';

import { fetchPinnedTo, resolveAndCheckHostname } from '../cimd/cimd.validator';
import { noopAuthLogger, type AuthLogger } from '../common/auth-logger.interface';
import { loadJose } from './jose.loader';
import {
  type JwksServiceOptions,
  type ProviderVerifyRef,
  type TokenVerifyFailure,
  type VerifyResult,
} from './jwks.types';
import { normalizeIssuer, trimSlash } from './jwks.utils';

/**
 * Asymmetric JWS algorithms accepted for transparent-mode (provider-JWKS)
 * verification. Pinned so a provider JWKS that (mis)publishes a symmetric
 * (`oct`) key can never let a token select an HMAC algorithm, and `none` is
 * always rejected (jose rejects it too, but pinning makes the intent explicit).
 */
const TRANSPARENT_JWT_ALGS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
] as const;

/** Hard cap on discovery / JWKS document size (defends against hostile bodies). */
const MAX_JWKS_FETCH_BYTES = 1_048_576; // 1 MiB
/** Max redirect hops followed during a discovery/JWKS fetch (each re-validated). */
const MAX_JWKS_FETCH_HOPS = 3;

/** The shortest time between two key refetches a token with an unknown `kid` starts, per provider. */
const UNKNOWN_KID_REFETCH_COOLDOWN_MS = 60_000;

/** How long a fetch that found no keys answers for its provider, before the next one is made. */
const FAILED_KEY_FETCH_TTL_MS = 5_000;

/** The shortest RSA key of a provider that verifies a token. One below 2048 bits does so with a warning. */
const MIN_RSA_KEY_BITS = 1024;

/** The length of an RSA key in bits: the bits of its modulus `n`. */
function rsaKeyBits(key: JWK): number {
  const modulus = Buffer.from(key.n ?? '', 'base64url')
    .toString('hex')
    .replace(/^0+/, '');
  return modulus ? modulus.length * 4 - (Math.clz32(parseInt(modulus[0], 16)) - 28) : 0;
}

/** The refusal of a provider-signed token without `exp`, worded as the gateway path (`jose`) words it. */
const MISSING_EXP_ERROR = 'missing required "exp" claim';

/**
 * Whether `error` is `jose` refusing a token that has no `exp`. `jose` checks
 * claims only once the signature verified, so the token is the provider's.
 */
function isMissingExpError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, claim, reason } = error as { code?: unknown; claim?: unknown; reason?: unknown };
  return code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' && claim === 'exp' && reason === 'missing';
}

/** Each failure in the order `jose` reaches its check: a later one means more of the token checked out. */
const FAILURE_DEPTH: readonly TokenVerifyFailure[] = [
  'jwks_unavailable',
  'malformed',
  'unsupported_algorithm',
  'unknown_key',
  'bad_signature',
  'missing_claim',
  'wrong_issuer',
  'not_yet_valid',
  'expired',
];

/** Which check refused a token, from the error `jose` threw. */
function tokenVerifyFailureOf(error: unknown): TokenVerifyFailure {
  const { code, claim, reason } = (typeof error === 'object' && error !== null ? error : {}) as {
    code?: unknown;
    claim?: unknown;
    reason?: unknown;
  };
  switch (code) {
    case 'ERR_JWT_EXPIRED':
      return 'expired';
    case 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED':
      return 'bad_signature';
    case 'ERR_JWKS_NO_MATCHING_KEY':
      return 'unknown_key';
    case 'ERR_JOSE_ALG_NOT_ALLOWED':
    case 'ERR_JOSE_NOT_SUPPORTED':
      return 'unsupported_algorithm';
    case 'ERR_JWT_CLAIM_VALIDATION_FAILED':
      if (claim === 'iss') return 'wrong_issuer';
      if (reason === 'missing') return 'missing_claim';
      return claim === 'nbf' && reason === 'check_failed' ? 'not_yet_valid' : 'malformed';
    default:
      return 'malformed';
  }
}

/** The failure that got further through the checks: it says more about the token. */
function deeperFailure(current: TokenVerifyFailure | undefined, next: TokenVerifyFailure): TokenVerifyFailure {
  return current && FAILURE_DEPTH.indexOf(current) >= FAILURE_DEPTH.indexOf(next) ? current : next;
}

// Warning message for weak RSA keys (shown only once per provider)
const WEAK_KEY_WARNING = `
⚠️  SECURITY WARNING: OAuth provider is using an RSA key smaller than 2048 bits.
    This is considered insecure and should be updated.
    Please contact your OAuth provider to upgrade their signing keys.
    Verification will proceed but with reduced security guarantees.
`;

export class JwksService {
  private readonly opts: Required<Omit<JwksServiceOptions, 'logger'>>;

  private readonly logger: AuthLogger;
  private warnedProviders = new Set<string>();

  // Orchestrator signing material
  private orchestratorKey!: {
    kid: string;
    privateKey: import('node:crypto').KeyObject;
    publicJwk: JSONWebKeySet;
    createdAt: number;
  };

  // The keys this server's own tokens verify with (see setPublicJwks)
  private publicJwks: JSONWebKeySet = { keys: [] };

  // Provider JWKS cache (providerId -> jwks + fetchedAt)
  private providerJwks = new Map<string, { jwks: JSONWebKeySet; fetchedAt: number }>();

  // The last key refetch an unknown `kid` started, per provider (see refetchForUnknownKid)
  private unknownKidRefetches = new Map<string, { startedAt: number; done: Promise<JSONWebKeySet | undefined> }>();

  // The key fetch in flight, or the last one that found none, per provider (see fetchProviderJwks)
  private keyFetches = new Map<string, { done: Promise<JSONWebKeySet | undefined>; failedAt?: number }>();

  constructor(opts?: JwksServiceOptions) {
    this.logger = opts?.logger ?? noopAuthLogger;
    this.opts = {
      orchestratorAlg: opts?.orchestratorAlg ?? 'RS256',
      rotateDays: opts?.rotateDays ?? 30,
      providerJwksTtlMs: opts?.providerJwksTtlMs ?? 6 * 60 * 60 * 1000, // 6h
      networkTimeoutMs: opts?.networkTimeoutMs ?? 5000, // 5s
    };
  }

  // ===========================================================================
  // Public JWKS (what /.well-known/jwks.json serves)
  // ===========================================================================

  /** The public keys this server's tokens verify with, served at `/.well-known/jwks.json`; empty for HMAC tokens. */
  async getPublicJwks(): Promise<JSONWebKeySet> {
    return { keys: [...this.publicJwks.keys] };
  }

  /** Set the public keys {@link getPublicJwks} serves (`LocalTokenKeys.publicJwks`). */
  setPublicJwks(jwks: JSONWebKeySet): void {
    this.publicJwks = { keys: [...jwks.keys] };
  }

  // ===========================================================================
  // Scope-aware verification API
  // ===========================================================================

  /**
   * Verify a token against candidate transparent providers.
   * Ensures JWKS are available (cached/TTL/AS discovery) per provider.
   */
  async verifyTransparentToken(token: string, candidates: ProviderVerifyRef[]): Promise<VerifyResult> {
    if (!candidates?.length) return { ok: false, error: 'no_providers' };
    const { createLocalJWKSet, decodeProtectedHeader, jwtVerify } = await loadJose();

    // Helpful only for error messages
    let kid: string | undefined;
    try {
      const header = decodeProtectedHeader(token);

      kid = typeof header?.kid === 'string' ? header.kid : undefined;
    } catch {
      /* empty */
    }

    // Set when a provider's key verified the signature but the token has no
    // `exp` (#272): then the refusal says so. Any other failure keeps the
    // generic reason, so a forged token learns nothing from the message.
    let missingExp = false;
    let failure: TokenVerifyFailure | undefined;

    for (const p of candidates) {
      let jwks: JSONWebKeySet | undefined;
      try {
        jwks = await this.getJwksForProvider(p);
        if (kid && !p.jwks?.keys?.length && !jwks?.keys?.some((key) => key.kid === kid)) {
          jwks = (await this.refetchForUnknownKid(p)) ?? jwks;
        }
        if (!jwks?.keys?.length) {
          failure = deeperFailure(failure, 'jwks_unavailable');
          continue;
        }
        const JWKS = createLocalJWKSet(jwks);
        // `undefined` when the provider opts out of issuer validation
        // (`verifyIssuer: false`); omit the `issuer` option so `jose` skips the
        // `iss` check entirely rather than comparing against a bogus value.
        const issuerConstraint = this.issuerConstraintFor(p);
        const { payload, protectedHeader } = await jwtVerify(token, JWKS, {
          // Pin to asymmetric algorithms so a symmetric key in the provider JWKS
          // can't be used to accept an HMAC-signed token, and `none` is refused.
          algorithms: [...TRANSPARENT_JWT_ALGS],
          ...(issuerConstraint ? { issuer: issuerConstraint } : {}),
          // A bearer token without `exp` would be valid forever (#272).
          requiredClaims: ['exp'],
        });

        return {
          ok: true,
          issuer: payload?.iss as string | undefined,
          sub: payload?.sub as string | undefined,
          providerId: p.id,
          header: protectedHeader,
          payload,
        };
      } catch (e: unknown) {
        // Check for weak RSA key error from jose library
        if (this.isWeakKeyError(e)) {
          const fallbackJwks = jwks ?? (await this.getJwksForProvider(p));
          if (fallbackJwks?.keys?.length) {
            const fallbackResult = await this.verifyWithWeakKey(token, fallbackJwks, p);
            if (fallbackResult.ok) {
              return fallbackResult;
            }
            if (fallbackResult.error === 'missing_exp') missingExp = true;
            if (fallbackResult.failure) failure = deeperFailure(failure, fallbackResult.failure);
          }
        }
        if (isMissingExpError(e)) missingExp = true;
        failure = deeperFailure(failure, tokenVerifyFailureOf(e));
        this.logger.debug('[JwksService] Failed to verify token for provider: %s', p.id, e);
        // try next provider
      }
    }

    if (missingExp) return { ok: false, error: MISSING_EXP_ERROR, failure };
    return { ok: false, error: `no_provider_verified${kid ? ` (kid=${kid})` : ''}`, failure };
  }

  /**
   * Issuer constraint passed to `jose` for a provider: the configured issuer
   * URL plus any explicitly configured `additionalIssuers`, each accepted with
   * and without a trailing slash (`jose` compares `iss` byte-for-byte and IdPs
   * differ on the trailing slash).
   *
   * Returns `undefined` ONLY when the provider explicitly opts out via
   * `verifyIssuer: false`, which disables issuer checking entirely. Otherwise
   * the set is derived ONLY from configuration — the token's own `iss` claim
   * must never be appended, since an allowlist that contains the unverified
   * claim accepts every issuer (GHSA-hvvp-67p3-j379). An empty/whitespace
   * `issuerUrl` yields a set that no real token can satisfy (safe fail), never
   * a silent bypass.
   */
  private issuerConstraintFor(p: ProviderVerifyRef): string[] | undefined {
    if (p.verifyIssuer === false) return undefined;
    const issuers = new Set<string>();
    for (const candidate of [p.issuerUrl, ...(p.additionalIssuers ?? [])]) {
      const normalized = normalizeIssuer(candidate);
      // Skip blank entries: adding '' (and '/') to the trust set would accept a
      // token whose `iss` claim is empty or "/" — a bypass if a misconfigured
      // `additionalIssuers` (or issuerUrl) contains a blank value.
      if (!normalized) continue;
      issuers.add(normalized);
      issuers.add(`${normalized}/`);
    }
    return [...issuers];
  }

  /**
   * Check if the error is due to weak RSA key (< 2048 bits)
   */
  private isWeakKeyError(error: unknown): boolean {
    // NOTE: This is a best-effort fallback keyed off `jose` error message text.
    // If `jose` changes this message format in a future major version, update this matcher and its tests.
    const message =
      typeof error === 'object' &&
      error !== null &&
      'message' in error &&
      typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : String(error);
    return message.includes('modulusLength') && message.includes('2048');
  }

  /**
   * Fallback verification for providers using RSA keys smaller than 2048 bits.
   * Logs a security warning but allows verification to proceed. A key below {@link MIN_RSA_KEY_BITS} verifies nothing.
   */
  private async verifyWithWeakKey(
    token: string,
    jwks: JSONWebKeySet,
    provider: ProviderVerifyRef,
  ): Promise<VerifyResult> {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) {
        return { ok: false, error: 'invalid_token_format', failure: 'malformed' };
      }

      const [headerB64, payloadB64, signatureB64] = parts;
      const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
      const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));

      // Find matching key
      const matchingKey = this.findMatchingKey(jwks, header);
      if (!matchingKey) {
        return { ok: false, error: 'no_matching_key', failure: 'unknown_key' };
      }
      const bits = rsaKeyBits(matchingKey);
      if (bits < MIN_RSA_KEY_BITS) {
        this.logger.warn(
          `[JwksService] The RSA key of provider ${provider.id} has ${bits} bits; a token needs a key of at least ${MIN_RSA_KEY_BITS}`,
        );
        return { ok: false, error: 'key_too_short', failure: 'unknown_key' };
      }

      // Verify signature using Node's crypto (via @frontmcp/utils).
      // NOTE: This fallback intentionally duplicates a small subset of `jose` verification behavior (tested with `jose@^6`).
      // - `jose` rejects weak RSA keys (<2048) by design; this provides a controlled fallback for OAuth providers still using smaller keys.
      // - RSA-PSS verification requires explicit padding/saltLength options (not supported via digest names like "RSA-PSS-SHA256").
      const signatureInput = `${headerB64}.${payloadB64}`;
      const signature = Buffer.from(signatureB64, 'base64url');

      const jwtAlg = typeof header.alg === 'string' ? header.alg : undefined;
      if (!jwtAlg) {
        return { ok: false, error: 'missing_alg', failure: 'malformed' };
      }

      const isValid = await rsaVerify(
        jwtAlg,
        Buffer.from(signatureInput),
        matchingKey as unknown as JsonWebKey,
        signature,
      );

      if (!isValid) {
        return { ok: false, error: 'signature_invalid', failure: 'bad_signature' };
      }

      // Validate issuer unless the provider explicitly opts out
      // (`verifyIssuer: false`) — mirrors the primary `jose` path above.
      if (provider.verifyIssuer !== false) {
        const payloadIssuerRaw = typeof payload.iss === 'string' ? payload.iss : undefined;
        if (!payloadIssuerRaw) {
          return { ok: false, error: 'issuer_mismatch', failure: 'wrong_issuer' };
        }
        const trustedIssuers = new Set(
          [provider.issuerUrl, ...(provider.additionalIssuers ?? [])].map((issuer) => normalizeIssuer(issuer)),
        );
        const payloadIssuer = normalizeIssuer(payloadIssuerRaw);
        if (!trustedIssuers.has(payloadIssuer)) {
          return { ok: false, error: 'issuer_mismatch', failure: 'wrong_issuer' };
        }
      }

      // Check expiration. `exp` is REQUIRED, as on the primary `jose` path: a
      // token without it would never expire (#272). A truthiness check would
      // also skip `exp: 0` (epoch-expired) and accept a non-numeric `exp`.
      // `exp` is exclusive (RFC 7519 §4.1.4): the token is expired AT that
      // second, as jose treats it.
      const nowSec = Math.floor(Date.now() / 1000);
      if (payload.exp === undefined) {
        return { ok: false, error: 'missing_exp', failure: 'missing_claim' };
      }
      if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= nowSec) {
        return { ok: false, error: 'token_expired', failure: 'expired' };
      }

      // Check not-before — reject not-yet-valid tokens, matching jose's primary
      // path (the fallback previously skipped `nbf`). Same present-and-valid
      // rule as `exp`.
      if (
        payload.nbf !== undefined &&
        (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf) || payload.nbf > nowSec)
      ) {
        return { ok: false, error: 'token_not_yet_valid', failure: 'not_yet_valid' };
      }

      // Emit warning (once per provider)
      if (!this.warnedProviders.has(provider.id)) {
        this.warnedProviders.add(provider.id);
        this.logger.warn(WEAK_KEY_WARNING);
        this.logger.warn('    Provider: %s (%s)', provider.id, provider.issuerUrl);
      }

      return {
        ok: true,
        issuer: payload.iss as string | undefined,
        sub: payload.sub as string | undefined,
        providerId: provider.id,
        header,
        payload,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'unknown';
      return { ok: false, error: `weak_key_verification_failed: ${message}`, failure: 'malformed' };
    }
  }

  /**
   * Find a matching key from JWKS based on token header
   */
  private findMatchingKey(jwks: JSONWebKeySet, header: { kid?: string; alg?: string }): JWK | undefined {
    // When the token carries a `kid`, require an EXACT match — never fall back to
    // another key. Falling back (to an alg match or "first RSA key") when the kid
    // is unknown is key-confusion-prone and lets a token whose kid names a
    // rotated/foreign key be verified against a different one.
    if (header.kid) {
      return jwks.keys.find((k) => k.kid === header.kid);
    }

    // No kid: match by algorithm.
    if (header.alg) {
      const byAlg = jwks.keys.find((k) => k.alg === header.alg || (k.kty === 'RSA' && header.alg?.startsWith('RS')));
      if (byAlg) return byAlg;
    }

    // Last resort (still no kid): first RSA key.
    return jwks.keys.find((k) => k.kty === 'RSA');
  }

  // ===========================================================================
  // Provider JWKS (cache + preload + discovery)
  // ===========================================================================

  /** Directly set provider JWKS (e.g., inline keys from config). */
  setProviderJwks(providerId: string, jwks: JSONWebKeySet) {
    this.providerJwks.set(providerId, { jwks, fetchedAt: Date.now() });
  }

  /**
   * Ensure JWKS for a provider:
   *   1) inline jwks (if provided) → cache & return
   *   2) cached & fresh (TTL)      → return
   *   3) explicit jwksUri          → fetch, cache, return
   *   4) `<issuer>/.well-known/jwks.json` → fetch, cache, return
   *   5) discover jwks_uri         → the issuer's OAuth authorization server
   *      metadata (RFC 8414), else its OpenID configuration (OpenID Connect
   *      Discovery 1.0 §4, where Google, Okta, Auth0 and Entra publish it),
   *      then fetch jwks_uri, cache, return
   */
  async getJwksForProvider(ref: ProviderVerifyRef): Promise<JSONWebKeySet | undefined> {
    // Inline keys win
    if (ref.jwks?.keys?.length) {
      this.setProviderJwks(ref.id, ref.jwks);
      return ref.jwks;
    }

    // Cache hit and fresh?
    const cached = this.providerJwks.get(ref.id);
    if (cached && Date.now() - cached.fetchedAt < this.opts.providerJwksTtlMs) {
      return cached.jwks;
    }

    const fetched = await this.fetchProviderJwks(ref);
    if (fetched) return fetched;

    // Bounded stale-serving: when a refetch fails, keep serving the cached keys
    // only within a grace window, then fail closed (return undefined). Otherwise
    // a revoked/rotated key would be trusted forever whenever the JWKS endpoint
    // is unreachable (e.g. an attacker DoS-ing it after a key compromise).
    const maxStaleMs = Math.max(this.opts.providerJwksTtlMs * 4, 60_000);
    if (cached && Date.now() - cached.fetchedAt < maxStaleMs) {
      return cached.jwks;
    }
    return undefined;
  }

  /**
   * Fetch a provider's keys again for a token whose `kid` the cached keys don't have (a key the
   * provider started using since), ahead of the cache's TTL. At most one refetch per provider per
   * {@link UNKNOWN_KID_REFETCH_COOLDOWN_MS}: tokens that arrive meanwhile wait for the one in flight or
   * use its result, so a flood of tokens with made-up `kid`s can't hammer the provider. Only freshly
   * fetched keys are returned: a failed refetch never revives cached keys past the stale window.
   */
  private refetchForUnknownKid(ref: ProviderVerifyRef): Promise<JSONWebKeySet | undefined> {
    const last = this.unknownKidRefetches.get(ref.id);
    if (last && Date.now() - last.startedAt < UNKNOWN_KID_REFETCH_COOLDOWN_MS) return last.done;

    const refetch: { startedAt: number; done: Promise<JSONWebKeySet | undefined> } = {
      startedAt: Date.now(),
      done: this.fetchProviderJwks(ref).then((jwks) => {
        this.unknownKidRefetches.set(ref.id, refetch);
        return jwks;
      }),
    };
    if (!isEdgeRuntime()) this.unknownKidRefetches.set(ref.id, refetch);
    return refetch.done;
  }

  /**
   * A provider's keys, fetched. Callers share the fetch in flight, and one that found no keys answers for
   * {@link FAILED_KEY_FETCH_TTL_MS}: tokens that arrive while a provider is down make no requests of their own.
   * An edge runtime cancels a request's I/O when the request ends, so a fetch another request started may never
   * settle: there only one that is over is shared, here and in {@link refetchForUnknownKid}.
   */
  private fetchProviderJwks(ref: ProviderVerifyRef): Promise<JSONWebKeySet | undefined> {
    const last = this.keyFetches.get(ref.id);
    if (last && (last.failedAt === undefined || Date.now() - last.failedAt < FAILED_KEY_FETCH_TTL_MS)) return last.done;

    const fetching: { done: Promise<JSONWebKeySet | undefined>; failedAt?: number } = {
      done: this.requestProviderJwks(ref).then((jwks) => {
        if (jwks) {
          this.keyFetches.delete(ref.id);
        } else {
          fetching.failedAt = Date.now();
          this.keyFetches.set(ref.id, fetching);
        }
        return jwks;
      }),
    };
    if (!isEdgeRuntime()) this.keyFetches.set(ref.id, fetching);
    return fetching.done;
  }

  /**
   * Fetch a provider's keys, and cache them: from `jwksUri`, else the conventional location, else
   * the `jwks_uri` of the issuer's OAuth or OpenID metadata. Every URL goes through the same scheme
   * and SSRF checks (`fetchJson`), `jwks_uri` included.
   */
  private async requestProviderJwks(ref: ProviderVerifyRef): Promise<JSONWebKeySet | undefined> {
    if (ref.jwksUri) {
      const fromUri = await this.tryFetchJwks(ref.id, ref.jwksUri);
      if (fromUri?.keys?.length) return fromUri;
    }

    const issuer = trimSlash(ref.issuerUrl);
    const fromWellKnown = await this.tryFetchJwks(ref.id, `${issuer}/.well-known/jwks.json`);
    if (fromWellKnown?.keys?.length) return fromWellKnown;
    for (const document of ['oauth-authorization-server', 'openid-configuration']) {
      const meta = await this.tryFetchAsMeta(`${issuer}/.well-known/${document}`);
      const uri = meta && typeof meta === 'object' && meta['jwks_uri'] ? String(meta['jwks_uri']) : undefined;
      if (uri) {
        const fromMeta = await this.tryFetchJwks(ref.id, uri);
        if (fromMeta?.keys?.length) return fromMeta;
      }
    }
    return undefined;
  }

  // ===========================================================================
  // Orchestrator keys (generation/rotation)
  // ===========================================================================

  /**
   * Return the orchestrator public JWKS (generates/rotates as needed, in memory).
   * @deprecated FrontMCP never signs with this key; `getPublicJwks()` serves the keys its tokens verify with.
   */
  async getOrchestratorJwks(): Promise<JSONWebKeySet> {
    this.ensureOrchestratorKey();
    return this.orchestratorKey.publicJwk;
  }

  /**
   * Return private signing key + kid for issuing orchestrator tokens.
   * @deprecated FrontMCP never signs with this key; configure `signKey` to sign tokens with your own key.
   */
  async getOrchestratorSigningKey(): Promise<{ kid: string; key: import('node:crypto').KeyObject; alg: string }> {
    this.ensureOrchestratorKey();
    return { kid: this.orchestratorKey.kid, key: this.orchestratorKey.privateKey, alg: this.opts.orchestratorAlg };
  }

  // ===========================================================================
  // Internals (fetch, rotation, helpers)
  // ===========================================================================

  private async tryFetchJwks(providerId: string, uri: string): Promise<JSONWebKeySet | undefined> {
    try {
      const jwks = await this.fetchJson<JSONWebKeySet>(uri);
      if (jwks?.keys?.length) {
        this.setProviderJwks(providerId, jwks);
        return jwks;
      }
    } catch {
      /* empty */
    }
    return undefined;
  }

  private async tryFetchAsMeta(url: string): Promise<Record<string, unknown> | undefined> {
    try {
      return await this.fetchJson(url);
    } catch {
      return undefined;
    }
  }

  private async fetchJson<T = unknown>(url: string): Promise<T> {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timer = setTimeout(() => ctl?.abort(), this.opts.networkTimeoutMs);
    try {
      let currentUrl = url;
      for (let hop = 0; ; hop++) {
        const parsed = new URL(currentUrl);

        // Scheme: require https; allow http only for localhost or in development.
        const host = parsed.hostname.toLowerCase();
        const isLocalhost =
          host === 'localhost' ||
          host === '127.0.0.1' ||
          host === '::1' ||
          host === '[::1]' ||
          host.endsWith('.localhost');
        if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && (isLocalhost || !isProduction()))) {
          throw new Error(`insecure scheme "${parsed.protocol}"`);
        }

        // SSRF: reject internal hosts / hosts resolving to internal addresses.
        // The issuer/jwksUri is config-derived, but a compromised or spoofable
        // IdP metadata document (or a 3xx) can still steer the fetch internal.
        // Preserve the localhost dev exception: a local IdP at localhost passes
        // the scheme check above, so it must not be blocked by the SSRF check in
        // non-production (in production, localhost is still rejected).
        // The fetch connects only to the addresses the check approved.
        let checkedAddresses: LookupAddress[] | undefined;
        if (!(isLocalhost && !isProduction())) {
          const ssrf = await resolveAndCheckHostname(parsed.hostname);
          if (!ssrf.allowed) throw new Error(`blocked host: ${ssrf.reason}`);
          checkedAddresses = ssrf.addresses;
        }

        const res = await fetchPinnedTo(checkedAddresses)(currentUrl, {
          method: 'GET',
          headers: { accept: 'application/json' },
          signal: ctl?.signal,
          // Follow redirects manually so each hop is re-validated (scheme + SSRF).
          redirect: 'manual',
        });

        if (isRedirectResponse(res) || !res.ok) {
          // A body that won't be read is cancelled, so the connection it holds is released.
          await res.body?.cancel().catch(() => undefined);
        }
        if (isRedirectResponse(res)) {
          const location = res.headers.get('location');
          if (!location) throw new Error('redirect without a readable Location header');
          if (hop >= MAX_JWKS_FETCH_HOPS) throw new Error('too many redirects');
          currentUrl = new URL(location, currentUrl).toString();
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const text = await readTextWithLimit(res, MAX_JWKS_FETCH_BYTES);
        return JSON.parse(text) as T;
      }
    } finally {
      clearTimeout(timer);
      ctl?.abort();
    }
  }

  private ensureOrchestratorKey(): void {
    const maxAge = this.opts.rotateDays * 24 * 60 * 60 * 1000;
    if (!this.orchestratorKey || Date.now() - this.orchestratorKey.createdAt > maxAge) {
      this.orchestratorKey = this.generateKey(this.opts.orchestratorAlg);
    }
  }

  private generateKey(alg: 'RS256' | 'ES256') {
    const { generateKeyPairSync } = require('node:crypto') as typeof import('node:crypto');
    if (alg === 'RS256') {
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const kid = bytesToHex(randomBytes(8));
      const publicJwk = publicKey.export({ format: 'jwk' });
      Object.assign(publicJwk, { kid, alg: 'RS256', use: 'sig', kty: 'RSA' });
      return { kid, privateKey, publicJwk: { keys: [publicJwk] }, createdAt: Date.now() };
    } else {
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const kid = bytesToHex(randomBytes(8));
      const publicJwk = publicKey.export({ format: 'jwk' });
      Object.assign(publicJwk, { kid, alg: 'ES256', use: 'sig', kty: 'EC' });
      return { kid, privateKey, publicJwk: { keys: [publicJwk] }, createdAt: Date.now() };
    }
  }
}
