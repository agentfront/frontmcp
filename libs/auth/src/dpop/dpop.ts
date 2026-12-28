/**
 * DPoP (RFC 9449) as the MCP DPoP extension (SEP-1932) profiles it: a client proves, on every request, that it holds
 * the private key its access token is bound to (`cnf.jkt`).
 */
import type { CryptoKey, JWK, JWTPayload } from 'jose';

import { randomUUID, ReceivedBytes, sha256Base64url, sha256Hex } from '@frontmcp/utils';

import { loadJose } from '../jwks/jose.loader';
import { DPOP_PROOF_MAX_AGE_SECONDS, DPOP_SIGNING_ALGORITHMS, type DpopSigningAlgorithm } from './dpop.constants';

/** The `typ` of every DPoP proof. */
export const DPOP_PROOF_TYPE = 'dpop+jwt';

const MAX_PROOF_LENGTH = 8_192;
/** How far apart the clocks of two instances may be for both to refuse a used proof, in seconds. */
const CLOCK_SKEW_SECONDS = 60;
const PRIVATE_JWK_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'oth'];

/** Why a DPoP proof was refused; a server answers each with `invalid_dpop_proof`. */
export type DpopRefusal =
  | 'malformed'
  | 'wrong_type'
  | 'unsupported_algorithm'
  | 'invalid_key'
  | 'invalid_signature'
  | 'missing_claim'
  | 'stale'
  | 'wrong_method'
  | 'wrong_url'
  | 'wrong_token_hash'
  | 'wrong_key'
  | 'replayed';

export class DpopProofError extends Error {
  constructor(readonly reason: DpopRefusal) {
    super(`The DPoP proof was refused: ${reason}`);
    this.name = 'DpopProofError';
  }
}

export interface DpopProofCheck {
  /** The request's one `DPoP` header. */
  proof: string;
  /** The request's HTTP method. */
  method: string;
  /** The request's URL; its query and fragment are ignored. */
  url: string;
  /** The access token the request presents: the proof's `ath` must be its hash. Unset at a token endpoint. */
  accessToken?: string;
  /** The thumbprint of the key the access token is bound to (`cnf.jkt`). */
  expectedJkt?: string;
  /** @default every asymmetric algorithm in {@link DPOP_SIGNING_ALGORITHMS} */
  algorithms?: readonly string[];
  /** @default 300 */
  maxAgeSeconds?: number;
  /** Claim `key` once across the deployment; `false` when it was claimed already. Without it, `jti` is not tracked. */
  claimOnce?(key: string, ttlMs: number): Promise<boolean>;
}

/** A proof that passed: the thumbprint of its key, to bind a token to or compare with `cnf.jkt`. */
export interface VerifiedDpopProof {
  jkt: string;
  jti: string;
}

/**
 * What the `cnf` claim of a token binds it to (RFC 7800): the thumbprint of a DPoP key, `'unsupported'` for a
 * confirmation FrontMCP cannot check, such as a client certificate (`x5t#S256`, RFC 8705), or undefined for a token
 * without `cnf`, which is a bearer token.
 */
export function tokenBindingOf(
  claims: Record<string, unknown> | undefined,
): { jkt: string } | 'unsupported' | undefined {
  const cnf = claims?.['cnf'] as { jkt?: unknown } | null | undefined;
  if (cnf === undefined) return undefined;
  return typeof cnf?.jkt === 'string' ? { jkt: cnf.jkt } : 'unsupported';
}

/** The `ath` of a proof that presents `accessToken`: its SHA-256, base64url (RFC 9449 §4.2). */
export function dpopAccessTokenHash(accessToken: string): string {
  return sha256Base64url(accessToken);
}

/** The `htu` a URL is compared by: its origin and path, without query or fragment (RFC 9449 §4.3). */
export function dpopTargetUri(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * Verify a DPoP proof (RFC 9449 §4.3): one JWT typed `dpop+jwt`, signed with an allowed asymmetric algorithm by the
 * public key in its header, whose `htm` and `htu` name this request, whose `iat` is within the window, whose `ath`
 * hashes the presented access token, whose key is the one the token is bound to, and whose `jti` was not seen before.
 *
 * @throws DpopProofError naming the check that refused it
 */
export async function verifyDpopProof(check: DpopProofCheck): Promise<VerifiedDpopProof> {
  const { proof } = check;
  if (!proof || proof.length > MAX_PROOF_LENGTH) throw new DpopProofError('malformed');
  const jose = await loadJose();

  let header: ReturnType<typeof jose.decodeProtectedHeader>;
  try {
    header = jose.decodeProtectedHeader(proof);
  } catch {
    throw new DpopProofError('malformed');
  }
  if (header.typ !== DPOP_PROOF_TYPE) throw new DpopProofError('wrong_type');
  const algorithms = check.algorithms ?? DPOP_SIGNING_ALGORITHMS;
  const algorithm = header.alg;
  if (typeof algorithm !== 'string' || !algorithms.includes(algorithm)) {
    throw new DpopProofError('unsupported_algorithm');
  }
  const jwk = header.jwk as JWK | undefined;
  if (!isPublicJwk(jwk)) throw new DpopProofError('invalid_key');

  let payload: JWTPayload;
  try {
    const key = await jose.importJWK(jwk, algorithm);
    ({ payload } = await jose.jwtVerify(proof, key, { algorithms: [algorithm], typ: DPOP_PROOF_TYPE }));
  } catch {
    throw new DpopProofError('invalid_signature');
  }

  const { jti, iat, htm, htu, ath } = payload as JWTPayload & { htm?: unknown; htu?: unknown; ath?: unknown };
  if (typeof jti !== 'string' || jti.length === 0 || typeof iat !== 'number') throw new DpopProofError('missing_claim');
  const maxAge = Math.min(check.maxAgeSeconds ?? DPOP_PROOF_MAX_AGE_SECONDS, DPOP_PROOF_MAX_AGE_SECONDS);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - iat) > maxAge) throw new DpopProofError('stale');
  if (htm !== check.method.toUpperCase()) throw new DpopProofError('wrong_method');
  const target = dpopTargetUri(check.url);
  if (typeof htu !== 'string' || target === undefined || dpopTargetUri(htu) !== target) {
    throw new DpopProofError('wrong_url');
  }
  if (check.accessToken !== undefined && ath !== dpopAccessTokenHash(check.accessToken)) {
    throw new DpopProofError('wrong_token_hash');
  }

  const jkt = await jose.calculateJwkThumbprint(jwk, 'sha256');
  if (check.expectedJkt !== undefined && jkt !== check.expectedJkt) throw new DpopProofError('wrong_key');
  // The proof is accepted for the whole of its last second, hence one more
  const claimTtlMs = (iat + maxAge + 1 + CLOCK_SKEW_SECONDS - nowSeconds) * 1000;
  if (check.claimOnce && !(await check.claimOnce(`dpop:${sha256Hex(`${jkt}\n${jti}`)}`, claimTtlMs))) {
    throw new DpopProofError('replayed');
  }
  return { jkt, jti };
}

function isPublicJwk(jwk: JWK | undefined): jwk is JWK {
  if (typeof jwk !== 'object' || jwk === null || Array.isArray(jwk)) return false;
  if (jwk.kty !== 'EC' && jwk.kty !== 'RSA' && jwk.kty !== 'OKP') return false;
  return PRIVATE_JWK_MEMBERS.every((member) => !(member in jwk));
}

export interface DpopChallengeOptions {
  algorithms: readonly string[];
  resourceMetadataUrl?: string;
  error?: 'invalid_dpop_proof' | 'invalid_token' | 'use_dpop_nonce' | 'insufficient_scope';
  errorDescription?: string;
  scope?: string;
}

/** A `DPoP` challenge for `WWW-Authenticate` (RFC 9449 §7.1), with SEP-1932's `algs` and `resource_metadata`. */
export function buildDpopChallenge(options: DpopChallengeOptions): string {
  const quote = (value: string) => `"${value.replace(/[^\x20-\x21\x23-\x5b\x5d-\x7e]/g, '')}"`;
  const params = [
    ...(options.error ? [`error=${quote(options.error)}`] : []),
    ...(options.errorDescription ? [`error_description=${quote(options.errorDescription)}`] : []),
    `algs=${quote(options.algorithms.join(' '))}`,
    ...(options.scope ? [`scope=${quote(options.scope)}`] : []),
    ...(options.resourceMetadataUrl ? [`resource_metadata=${quote(options.resourceMetadataUrl)}`] : []),
  ];
  return `DPoP ${params.join(', ')}`;
}

/** A client's DPoP key pair: it signs a proof for each request and names the thumbprint its tokens are bound to. */
export class DpopKey {
  private constructor(
    private readonly privateKey: CryptoKey,
    readonly publicJwk: JWK,
    readonly algorithm: DpopSigningAlgorithm,
    readonly thumbprint: string,
  ) {}

  /** A new non-extractable key pair. */
  static async generate(algorithm: DpopSigningAlgorithm = 'ES256'): Promise<DpopKey> {
    const jose = await loadJose();
    const { privateKey, publicKey } = await jose.generateKeyPair(algorithm, { extractable: false });
    const { kty, crv, x, y, n, e } = await jose.exportJWK(publicKey);
    const publicJwk = Object.fromEntries(
      Object.entries({ kty, crv, x, y, n, e }).filter(([, value]) => value !== undefined),
    ) as JWK;
    return new DpopKey(privateKey, publicJwk, algorithm, await jose.calculateJwkThumbprint(publicJwk, 'sha256'));
  }

  /** A proof for one request; `accessToken` adds its `ath`, `nonce` the server's nonce. */
  async proof(method: string, url: string, options: { accessToken?: string; nonce?: string } = {}): Promise<string> {
    const jose = await loadJose();
    return new jose.SignJWT({
      jti: randomUUID(),
      htm: method.toUpperCase(),
      htu: dpopTargetUri(url) ?? url,
      ...(options.accessToken !== undefined && { ath: dpopAccessTokenHash(options.accessToken) }),
      ...(options.nonce !== undefined && { nonce: options.nonce }),
    })
      .setProtectedHeader({ alg: this.algorithm, typ: DPOP_PROOF_TYPE, jwk: this.publicJwk })
      .setIssuedAt()
      .sign(this.privateKey);
  }
}

/**
 * A `fetch` that presents a DPoP-bound access token: `Authorization: DPoP <token>` and a fresh proof on every request.
 * When the server answers `use_dpop_nonce` with a `DPoP-Nonce`, it retries once with that nonce and keeps it
 * (SEP-1932); a `Request` body over 1 MiB is streamed once and not retried. Pass it as an MCP client transport's `fetch`.
 */
export function dpopFetch(key: DpopKey, accessToken: string, baseFetch: typeof fetch = fetch): typeof fetch {
  let nonce: string | undefined;
  const send = async (request: Request) => {
    const headers = new Headers(request.headers);
    headers.set('authorization', `DPoP ${accessToken}`);
    headers.set('dpop', await key.proof(request.method, request.url, { accessToken, nonce }));
    const response = await baseFetch(new Request(request, { headers }));
    nonce = response.headers.get('dpop-nonce') ?? nonce;
    return response;
  };
  return async (input, init) => {
    const { request, replay } = await withReplay(new Request(input, init), init);
    const response = await send(request);
    const challenge = response.headers.get('www-authenticate') ?? '';
    if (response.status !== 401 || !replay || !challenge.includes('use_dpop_nonce')) return response;
    return send(replay);
  };
}

const MAX_REPLAY_BODY_BYTES = 1024 * 1024;

async function withReplay(
  request: Request,
  init: RequestInit | undefined,
): Promise<{ request: Request; replay?: Request }> {
  if (request.body === null || typeof init?.body === 'string') return { request, replay: request.clone() };
  if (init?.body !== undefined && init.body !== null) return { request };
  const signal = request.signal;
  signal.throwIfAborted();
  const reader = request.body.getReader();
  const received = new ReceivedBytes();
  let size = 0;
  for (;;) {
    const { done, value } = await readUnlessAborted(reader, signal);
    if (done) {
      const body = received.take();
      return { request: new Request(request, { body }), replay: new Request(request, { body }) };
    }
    received.add(value);
    size += value.byteLength;
    if (size > MAX_REPLAY_BODY_BYTES) {
      const rest = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(received.take()),
        pull: async (controller) => {
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel: (reason) => reader.cancel(reason),
      });
      return { request: new Request(request, { body: rest, duplex: 'half' } as RequestInit) };
    }
  }
}

function readUnlessAborted(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reader.cancel(signal.reason).catch(() => undefined);
      reject(signal.reason);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    reader
      .read()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}
