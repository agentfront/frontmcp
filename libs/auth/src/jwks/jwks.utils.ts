import type { TokenVerifyFailure, VerifyResult } from './jwks.types';

export function trimSlash(s: string) {
  // Safe: Use simple character-by-character approach to avoid ReDoS
  const str = s ?? '';
  let end = str.length;
  while (end > 0 && str[end - 1] === '/') {
    end--;
  }
  return str.slice(0, end);
}
export function normalizeIssuer(u?: string) {
  return trimSlash(String(u ?? ''));
}

/** Safe, no-verify JWT payload decode (returns undefined on error). */
export function decodeJwtPayloadSafe(token?: string): Record<string, unknown> | undefined {
  if (!token) return undefined;
  const parts = token.split('.');
  if (parts.length < 2) return undefined;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json =
      typeof Buffer !== 'undefined'
        ? Buffer.from(b64, 'base64').toString('utf8')
        : // browser fallback
          atob(b64);
    const obj = JSON.parse(json);
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? (obj as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Refusals a token reaches only after its signature checked out under this server's own keys. */
const OWN_KEY_FAILURES: ReadonlySet<TokenVerifyFailure> = new Set<TokenVerifyFailure>([
  'missing_claim',
  'wrong_issuer',
  'not_yet_valid',
  'expired',
  'wrong_audience',
]);

/**
 * Whether a JWT a public server refused is still one of its own, so an invalid token rather than a foreign one
 * (BC2-023): its signature checked out under this server's keys and a claim failed (it is for another resource,
 * expired, names another issuer that shares the key, ...), or it names this server as its issuer. The MCP
 * authorization spec has a server reject a token that was not issued for it, so such a token is answered 401 with
 * `WWW-Authenticate` under every `foreignTokens` setting. Only a token from an issuer this server does not know, which
 * it cannot verify, is foreign.
 */
export function isOwnServerToken(result: VerifyResult, token: string, ownIssuers: readonly string[]): boolean {
  if (result.failure !== undefined && OWN_KEY_FAILURES.has(result.failure)) return true;
  const iss = decodeJwtPayloadSafe(token)?.['iss'];
  if (typeof iss !== 'string' || iss.length === 0) return false;
  const named = normalizeIssuer(iss);
  return ownIssuers.some((own) => normalizeIssuer(own) === named);
}
