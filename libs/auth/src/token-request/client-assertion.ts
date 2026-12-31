/**
 * The client half of `private_key_jwt` (RFC 7523 section 2.2, RFC 10070 section 4): this process authenticates at an
 * authorization server's token endpoint with a short-lived JWT, instead of a client secret.
 */
import { randomUUID } from '@frontmcp/utils';

import { MAX_ASSERTION_LENGTH } from '../assertion-grants/assertion-grants.constants';
import { CLIENT_ASSERTION_TYPE_JWT_BEARER } from '../cimd/cimd-client-assertion';
import { loadJose } from '../jwks/jose.loader';

/** The `typ` of a client assertion (RFC 10070 section 4). */
export const CLIENT_ASSERTION_JWT_TYPE = 'client-authentication+jwt';

/** How long an assertion this client sends is valid, in seconds. */
export const SENT_CLIENT_ASSERTION_LIFETIME_SECONDS = 60;

/** The client assertion one token request needs. */
export interface ClientAssertionRequest {
  /** The issuer of the authorization server it is for: its only `aud`, as a string. */
  issuer: string;
  /** Its `iss` and `sub`. */
  clientId: string;
  /** The algorithms that server takes; the assertion's `alg` must be one of them. */
  allowedAlgorithms: readonly string[];
  /** Its `iat`, in seconds since the epoch. */
  issuedAt: number;
  /** Its `exp`, in seconds since the epoch. */
  expiresAt: number;
  /** Its `jti`. */
  jwtId: string;
}

/**
 * Signs a client assertion with a key FrontMCP never sees, such as one in a KMS, and returns the JWT. Its `typ` should
 * be `client-authentication+jwt`, and its `kid` the id the key is registered with. Called for every token request.
 */
export type SignClientAssertion = (request: ClientAssertionRequest) => string | Promise<string>;

/** The client cannot authenticate as it is configured; nothing was sent. The message is for the log. */
export class ClientAuthenticationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientAuthenticationError';
  }
}

/**
 * The form parameters that authenticate a client in one token request. Each call asks for a new assertion, so a
 * repeated request never carries the one before.
 * @throws ClientAuthenticationError when `sign` fails, or signs something else than it was asked for
 */
export async function clientAssertionParams(
  sign: SignClientAssertion,
  asked: Pick<ClientAssertionRequest, 'issuer' | 'clientId' | 'allowedAlgorithms'>,
): Promise<Record<string, string>> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresAt = issuedAt + SENT_CLIENT_ASSERTION_LIFETIME_SECONDS;
  const request: ClientAssertionRequest = { ...asked, issuedAt, expiresAt, jwtId: randomUUID() };
  let assertion: unknown;
  try {
    // A copy: what it returns is compared with what was asked for
    assertion = await sign({ ...request, allowedAlgorithms: [...request.allowedAlgorithms] });
  } catch (error) {
    throw new ClientAuthenticationError(`signClientAssertion failed: ${(error as Error)?.message ?? String(error)}`);
  }
  const problem = await assertionProblem(assertion, request);
  if (problem) throw new ClientAuthenticationError(`signClientAssertion returned ${problem}, so it was not sent`);
  return { client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER, client_assertion: assertion as string };
}

/** Why a signed assertion is not the one that was asked for, or undefined. */
async function assertionProblem(assertion: unknown, request: ClientAssertionRequest): Promise<string | undefined> {
  if (typeof assertion !== 'string' || assertion.length > MAX_ASSERTION_LENGTH) return 'no usable JWT';
  const { decodeJwt, decodeProtectedHeader } = await loadJose();
  let alg: unknown;
  let claims: Record<string, unknown>;
  try {
    ({ alg } = decodeProtectedHeader(assertion));
    claims = decodeJwt(assertion);
  } catch {
    return 'no usable JWT';
  }
  if (typeof alg !== 'string' || !request.allowedAlgorithms.includes(alg)) {
    return 'a JWT whose alg is not one of allowedAlgorithms';
  }
  const { clientId, issuer, issuedAt, expiresAt, jwtId } = request;
  const expected = { iss: clientId, sub: clientId, aud: issuer, iat: issuedAt, exp: expiresAt, jti: jwtId };
  const wrong = Object.entries(expected).find(([name, value]) => claims[name] !== value);
  return wrong && `a JWT with another ${wrong[0]} than it was asked for`;
}
