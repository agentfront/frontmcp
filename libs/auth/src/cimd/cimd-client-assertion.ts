/**
 * `private_key_jwt` client authentication (RFC 7523 §2.2 and §3 as RFC 10070 §4 updates them, RFC 7521 §4.2): the
 * client signs a short-lived JWT for this server's issuer with a key from its `jwks` / `jwks_uri`.
 */
import type { JSONWebKeySet, JWTPayload } from 'jose';

import { sha256Hex } from '@frontmcp/utils';

import { normalizeJwtType } from '../assertion-grants/assertion-grants.header';
import { loadJose } from '../jwks/jose.loader';
import { CimdClientAssertionError, CimdError, type ClientAssertionRefusal } from './cimd.errors';

/** The `client_assertion_type` of a JWT client assertion (RFC 7523 §2.2). */
export const CLIENT_ASSERTION_TYPE_JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/** The signature algorithms a client assertion may use: asymmetric only, so never `none` or `HS*`. */
export const CLIENT_ASSERTION_SIGNING_ALGORITHMS = [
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
  'Ed25519',
];

/** The normalized `typ` values of a client assertion. One may also have none: RFC 10070 §4 asks servers not to require it. */
const CLIENT_ASSERTION_JWT_TYPES = ['application/jwt', 'application/client-authentication+jwt'];

/** How far in the future an assertion's `exp` may be. */
export const MAX_CLIENT_ASSERTION_LIFETIME_SECONDS = 600;

const CLOCK_TOLERANCE_SECONDS = 30;
const MAX_CLIENT_ASSERTION_LENGTH = 16_384;

/** What a token request carries to authenticate a `private_key_jwt` client. */
export interface ClientAssertionInput {
  /** The request's `client_assertion_type`. */
  type?: string;
  /** The request's `client_assertion`. */
  assertion?: string;
  /** This server's issuer, the only value the assertion's `aud` may hold; several when it has several addresses. */
  audiences: readonly string[];
  /** This server's token endpoint as its metadata publishes it, which {@link ClientAssertionCheck.mayNameTokenEndpoint} admits. */
  publishedTokenEndpoint?: string;
  /** Every spelling of this server's token endpoint: the log tells an assertion for one apart. */
  tokenEndpoints?: readonly string[];
}

/** What {@link verifyClientAssertion} answers. */
export interface VerifiedClientAssertion {
  /** The one audience the assertion names: this server's issuer, or its token endpoint. */
  audience: string;
}

/** {@link ClientAssertionInput}, with the store that makes each assertion's `jti` single-use. */
export interface ClientAssertionCheck extends ClientAssertionInput {
  /**
   * Claim `key` for `ttlMs`, exactly once across the deployment.
   * @returns `true` for the first claim, `false` when the key was already claimed or the store is unavailable
   */
  claimOnce(key: string, ttlMs: number): Promise<boolean>;
  /** Whether the client may name the published token endpoint instead of the issuer (`auth.clientAssertions`). */
  mayNameTokenEndpoint?: boolean;
}

interface ClientAssertionContext extends ClientAssertionCheck {
  clientId: string;
  /** The client's keys; `refresh` asks for a fresh copy when the cached ones have none for the assertion. */
  keys(refresh: boolean): Promise<JSONWebKeySet>;
}

type Jose = Awaited<ReturnType<typeof loadJose>>;

const SIGNATURE_FAILED = 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED';
/** How many keys are tried for an assertion that does not say which one signed it. */
const MAX_KEYS_TRIED = 20;

/**
 * Verify a client assertion: a `typ` that is absent, `JWT` or `client-authentication+jwt`; an asymmetric signature by
 * one of the client's keys; `iss` and `sub` equal to the `client_id`; an `aud` that names this server's issuer and
 * nothing else (RFC 10070 §4), or, for a client that may, its published token endpoint; an `exp` at most {@link MAX_CLIENT_ASSERTION_LIFETIME_SECONDS} ahead; `nbf` and `iat`
 * not in the future; and a `jti` never seen before within the assertion's lifetime.
 *
 * @throws CimdClientAssertionError naming the check that refused it
 */
export async function verifyClientAssertion(context: ClientAssertionContext): Promise<VerifiedClientAssertion> {
  const { clientId, assertion } = context;
  const refuse = (reason: ClientAssertionRefusal) => new CimdClientAssertionError(clientId, reason);

  if (!assertion) throw refuse('missing_assertion');
  if (context.type !== CLIENT_ASSERTION_TYPE_JWT_BEARER) throw refuse('unsupported_assertion_type');
  if (assertion.length > MAX_CLIENT_ASSERTION_LENGTH) throw refuse('malformed');

  const jose = await loadJose();
  let header: { typ?: unknown; alg?: unknown; kid?: unknown };
  try {
    header = jose.decodeProtectedHeader(assertion);
  } catch {
    throw refuse('malformed');
  }
  if (!isClientAssertionType(header.typ)) throw refuse('wrong_type');
  const algorithm = header.alg;
  if (typeof algorithm !== 'string' || !CLIENT_ASSERTION_SIGNING_ALGORITHMS.includes(algorithm)) {
    throw refuse('unsupported_algorithm');
  }

  let payload: JWTPayload;
  try {
    payload = await verifySignedClaims(jose, context, header.kid !== undefined);
  } catch (error) {
    if (error instanceof CimdError) throw error;
    throw refuse(refusalFor(error));
  }

  const checked = checkAudience(payload.aud, context);
  if ('refusal' in checked) throw refuse(checked.refusal);
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = payload.exp ?? now;
  if (expiresAt - now > MAX_CLIENT_ASSERTION_LIFETIME_SECONDS) throw refuse('lifetime_too_long');
  if (typeof payload.iat === 'number' && payload.iat > now + CLOCK_TOLERANCE_SECONDS) throw refuse('not_yet_valid');
  if (typeof payload.jti !== 'string' || payload.jti.length === 0) throw refuse('missing_claim');

  const ttlMs = (expiresAt - now + CLOCK_TOLERANCE_SECONDS) * 1000;
  const claimed = await context.claimOnce(`client-assertion:${sha256Hex(`${clientId}\n${payload.jti}`)}`, ttlMs);
  if (!claimed) throw refuse('replayed');
  return { audience: checked.audience };
}

/** Whether a `typ` header is one a client assertion may have. */
function isClientAssertionType(typ: unknown): boolean {
  if (typ === undefined) return true;
  return typeof typ === 'string' && CLIENT_ASSERTION_JWT_TYPES.includes(normalizeJwtType(typ));
}

/** The one audience an `aud` names, as text or as a list of one, compared as strings (RFC 10070 §4); else why not. */
function checkAudience(
  aud: JWTPayload['aud'],
  { audiences, publishedTokenEndpoint, mayNameTokenEndpoint, tokenEndpoints = [] }: ClientAssertionCheck,
): VerifiedClientAssertion | { refusal: ClientAssertionRefusal } {
  const named = Array.isArray(aud) ? aud : [aud];
  const accepted = mayNameTokenEndpoint ? [...audiences, publishedTokenEndpoint] : audiences;
  const [audience] = named;
  if (named.length === 1 && typeof audience === 'string' && accepted.includes(audience)) return { audience };
  const namesTokenEndpoint = named.some((value) => value !== undefined && tokenEndpoints.includes(value));
  return { refusal: namesTokenEndpoint ? 'token_endpoint_audience' : 'wrong_audience' };
}

/**
 * Verify the signature and the registered claims except `aud`. The keys are fetched again once when none matches the
 * header, or when the assertion names no key (`kid`) and none of them signed it: a client may be replacing its key.
 */
async function verifySignedClaims(jose: Jose, context: ClientAssertionContext, hasKid: boolean): Promise<JWTPayload> {
  const options = {
    algorithms: CLIENT_ASSERTION_SIGNING_ALGORITHMS,
    issuer: context.clientId,
    subject: context.clientId,
    requiredClaims: ['aud', 'exp', 'jti'],
    clockTolerance: CLOCK_TOLERANCE_SECONDS,
  };
  const verifyWith = async (refresh: boolean) => {
    const keys = jose.createLocalJWKSet(await context.keys(refresh));
    const assertion = context.assertion ?? '';
    try {
      return (await jose.jwtVerify(assertion, keys, options)).payload;
    } catch (error) {
      if (errorCode(error) !== 'ERR_JWKS_MULTIPLE_MATCHING_KEYS') throw error;
      const signer = await signerAmong(jose, assertion, error as AsyncIterable<CryptoKey>);
      return (await jose.jwtVerify(assertion, signer, options)).payload;
    }
  };
  try {
    return await verifyWith(false);
  } catch (error) {
    const code = errorCode(error);
    const mayHaveNewKey = code === 'ERR_JWKS_NO_MATCHING_KEY' || (!hasKid && code === SIGNATURE_FAILED);
    if (!mayHaveNewKey) throw error;
    return verifyWith(true);
  }
}

/**
 * Which of the keys that fit the header signed the assertion. A key that cannot be used is passed over.
 * @throws the signature error of `jose` when none of the first {@link MAX_KEYS_TRIED} did
 */
async function signerAmong(jose: Jose, assertion: string, candidates: AsyncIterable<CryptoKey>): Promise<CryptoKey> {
  let failure: unknown = Object.assign(new Error('No key could be used'), { code: 'ERR_JWKS_NO_MATCHING_KEY' });
  let tried = 0;
  for await (const key of candidates) {
    if (++tried > MAX_KEYS_TRIED) break;
    try {
      await jose.compactVerify(assertion, key, { algorithms: CLIENT_ASSERTION_SIGNING_ALGORITHMS });
      return key;
    } catch (error) {
      const code = errorCode(error);
      if (code === SIGNATURE_FAILED) failure = error;
      // A fault of the assertion is the same with each key; any other one is of this key, such as a short RSA key
      else if (typeof code === 'string' && code.startsWith('ERR_JW')) throw error;
    }
  }
  throw failure;
}

/** The refusal a `jose` error stands for, read from its `code` (the class may come from either module build). */
function refusalFor(error: unknown): ClientAssertionRefusal {
  const { claim, reason } = error as { claim?: string; reason?: string };
  switch (errorCode(error)) {
    case 'ERR_JOSE_ALG_NOT_ALLOWED':
      return 'unsupported_algorithm';
    case 'ERR_JWKS_NO_MATCHING_KEY':
    case 'ERR_JWKS_INVALID':
    case 'ERR_JWK_INVALID':
      return 'unknown_key';
    case SIGNATURE_FAILED:
      return 'bad_signature';
    case 'ERR_JWT_EXPIRED':
      return 'expired';
    case 'ERR_JWT_CLAIM_VALIDATION_FAILED':
      if (reason === 'missing') return 'missing_claim';
      if (claim === 'iss') return 'wrong_issuer';
      if (claim === 'sub') return 'wrong_subject';
      if (claim === 'nbf') return 'not_yet_valid';
      return 'malformed';
    default:
      return 'malformed';
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null ? (error as { code?: string }).code : undefined;
}
