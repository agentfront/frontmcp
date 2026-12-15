// The checks on an assertion's protected header that run before any entry lookup or key fetch, for every profile.
import { loadJose } from '../jwks/jose.loader';
import { MAX_ASSERTION_LENGTH } from './assertion-grants.constants';
import type { AssertionGrantProfile } from './assertion-grants.types';

/** Asymmetric algorithms only: never `none` or `HS*`, which a verifier holding only public keys cannot check. */
export const ASSERTION_SIGNING_ALGORITHMS: readonly string[] = [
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

/** The profile each normalized `typ` selects: the profile is a function of `typ` alone. */
const PROFILE_OF_TYPE = new Map<string, AssertionGrantProfile>([
  ['application/oauth-id-jag+jwt', 'id-jag'],
  ['application/oauth-wag+jwt', 'wag'],
]);

/** Header parameters that bring their own keys, critical extensions or an unencoded payload. */
const REFUSED_HEADER_PARAMETERS = ['crit', 'jku', 'jwk', 'x5u', 'x5c', 'b64'];

/** Why an assertion's header was refused; the token endpoint answers each with `invalid_grant`. */
export type AssertionHeaderRefusal = 'malformed' | 'untyped' | 'unsupported_algorithm' | 'unsupported_header';

/** What the checks read from an accepted header. */
export interface AssertionHeader {
  /** The profile its `typ` selects. */
  profile: AssertionGrantProfile;
  /** Its `typ`, normalized (RFC 7515 §4.1.9). */
  typ: string;
  /** Its `alg`, one of {@link ASSERTION_SIGNING_ALGORITHMS}. */
  alg: string;
}

export type AssertionHeaderCheck = { header: AssertionHeader } | { refusal: AssertionHeaderRefusal };

/** A `typ` as RFC 7515 §4.1.9 compares it: lowercase, with `application/` before it when it has no `/`. */
export function normalizeJwtType(typ: string): string {
  const lowercase = typ.toLowerCase();
  return lowercase.includes('/') ? lowercase : `application/${lowercase}`;
}

/** The grant profile a `typ` header value selects, or undefined. */
export function grantProfileOfType(typ: unknown): AssertionGrantProfile | undefined {
  return typeof typ === 'string' ? PROFILE_OF_TYPE.get(normalizeJwtType(typ)) : undefined;
}

/** Check an assertion's size and protected header: a JWS whose `typ` names a profile and `alg` an asymmetric algorithm. */
export async function checkAssertionHeader(assertion: string): Promise<AssertionHeaderCheck> {
  if (!assertion || assertion.length > MAX_ASSERTION_LENGTH) return { refusal: 'malformed' };
  if (assertion.split('.').length !== 3) return { refusal: 'malformed' };
  const jose = await loadJose();
  let header: Record<string, unknown>;
  try {
    header = jose.decodeProtectedHeader(assertion) as Record<string, unknown>;
  } catch {
    return { refusal: 'malformed' };
  }
  if (REFUSED_HEADER_PARAMETERS.some((parameter) => Object.hasOwn(header, parameter))) {
    return { refusal: 'unsupported_header' };
  }
  if (typeof header['cty'] === 'string' && normalizeJwtType(header['cty']) === 'application/jwt') {
    return { refusal: 'unsupported_header' };
  }
  const profile = grantProfileOfType(header['typ']);
  if (profile === undefined) return { refusal: 'untyped' };
  const alg = header['alg'];
  if (typeof alg !== 'string' || !ASSERTION_SIGNING_ALGORITHMS.includes(alg)) {
    return { refusal: 'unsupported_algorithm' };
  }
  return { header: { profile, typ: normalizeJwtType(header['typ'] as string), alg } };
}

/** The `error_description` the token endpoint sends for a refused header. */
export function assertionHeaderRefusalDescription(refusal: AssertionHeaderRefusal): string {
  if (refusal === 'untyped') {
    return "The assertion's typ names no grant profile this server accepts; the platform must issue a typed grant";
  }
  return `The assertion was refused: ${refusal}`;
}
