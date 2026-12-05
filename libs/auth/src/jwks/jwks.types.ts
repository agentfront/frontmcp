import type { JSONWebKeySet } from 'jose';

import type { AuthLogger } from '../common/auth-logger.interface';

export type JwksServiceOptions = {
  /** @deprecated Only for `getOrchestratorJwks()`/`getOrchestratorSigningKey()`, which FrontMCP never signs with. */
  orchestratorAlg?: 'RS256' | 'ES256';
  /** @deprecated Only for `getOrchestratorJwks()`/`getOrchestratorSigningKey()`, which FrontMCP never signs with. */
  rotateDays?: number;
  /** TTL (ms) for cached provider JWKS before attempting refresh. Default: 6h */
  providerJwksTtlMs?: number;
  /** Timeout (ms) for network metadata/JWKS fetches. Default: 5s */
  networkTimeoutMs?: number;
  /** Optional logger. If not provided, logging is disabled. */
  logger?: AuthLogger;
};

/** Rich descriptor used by verification & fetching */
export type ProviderVerifyRef = {
  id: string;
  issuerUrl: string; // upstream issuer (e.g., https://idp.example.com)
  /**
   * Additional `iss` claim values to trust beyond `issuerUrl`. Explicit
   * allowlist for deployments where tokens are minted with an issuer that
   * differs from the JWKS host (e.g. an auth gateway that rewrites the
   * issuer). SECURITY: entries are trusted verbatim — populate only from
   * static configuration, never from request or token data.
   */
  additionalIssuers?: string[];
  /**
   * When `false`, DISABLE issuer (`iss`) validation entirely for this provider
   * — any token signed by a key in the JWKS is accepted regardless of issuer.
   * Defaults to enabled (issuer is validated). SECURITY: a deliberate opt-out
   * for trusted gateways whose re-minted issuer cannot be enumerated with
   * `additionalIssuers`; never enable it based on request or token data.
   */
  verifyIssuer?: boolean;
  jwksUri?: string; // optional explicit JWKS uri
  jwks?: JSONWebKeySet; // optional inline keys (prioritized)
};

/**
 * Which check refused a token, for the server's own logs and health checks. Never answer a caller with it: a caller
 * learns only that its token was refused.
 */
export type TokenVerifyFailure =
  | 'jwks_unavailable'
  | 'malformed'
  | 'unsupported_algorithm'
  | 'unknown_key'
  | 'bad_signature'
  | 'missing_claim'
  | 'wrong_issuer'
  | 'not_yet_valid'
  | 'expired'
  /** Every check passed but the token is for another resource (`aud`): the verifier was given the audience. */
  | 'wrong_audience';

export type VerifyResult = {
  ok: boolean;
  issuer?: string;
  sub?: string;
  providerId?: string;
  header?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  error?: string;
  /** Set on a refusal: which check refused the token, or `jwks_unavailable` when no provider had keys to check it. */
  failure?: TokenVerifyFailure;
};
