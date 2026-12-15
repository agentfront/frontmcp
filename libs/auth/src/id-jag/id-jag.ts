/**
 * Identity Assertion JWT Authorization Grants (ID-JAG, draft-ietf-oauth-identity-assertion-authz-grant), as the MCP
 * Enterprise-Managed Authorization extension (SEP-990) profiles them: an enterprise identity provider vouches for a
 * user, and this authorization server issues an access token for its MCP server without a sign-in.
 */
import type { JSONWebKeySet, JWTPayload, JWTVerifyGetKey } from 'jose';

import { loadJose } from '../jwks/jose.loader';
import { isSecureIdJagUrl } from './id-jag.config';
import { ID_JAG_JWT_TYPE } from './id-jag.constants';

export * from './id-jag.config';
export * from './id-jag.constants';

/** Asymmetric algorithms only: never `none` or `HS*`, which a verifier holding only public keys cannot check. */
const ID_JAG_SIGNING_ALGORITHMS = [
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
const CLOCK_TOLERANCE_SECONDS = 30;
const MAX_ASSERTION_LENGTH = 16_384;

/** An identity provider whose ID-JAGs this server trusts, and where its signing keys are. */
export interface IdJagIssuerConfig {
  /** The identity provider's issuer identifier, exactly as its ID-JAGs' `iss`. */
  issuer: string;
  /** Its public keys inline. */
  jwks?: JSONWebKeySet;
  /** Where its public keys are, when not inline: an https URL, or http on a loopback host; anything else fails startup. */
  jwksUri?: string;
  /**
   * Put before the ID-JAG's `sub` in the access token's `sub`, to keep the subjects of two issuers apart. With several
   * issuers, every issuer but at most one needs one, and no prefix may start another; else the server does not start.
   */
  subjectPrefix?: string;
  /** The tenants its ID-JAGs may name in `tenant`, none shared with another issuer; unset, only a sole issuer may. */
  tenants?: string[];
}

/** `auth.idJag`: the identity providers whose ID-JAGs the token endpoint redeems. */
export interface IdJagOptions {
  issuers: IdJagIssuerConfig[];
}

/** Why an ID-JAG was refused; the token endpoint answers each with `invalid_grant`. */
export type IdJagRefusal =
  | 'malformed'
  | 'wrong_type'
  | 'untrusted_issuer'
  | 'invalid_signature'
  | 'expired'
  | 'wrong_audience'
  | 'missing_claim'
  | 'client_mismatch'
  | 'wrong_resource'
  | 'wrong_tenant';

export class IdJagError extends Error {
  constructor(readonly reason: IdJagRefusal) {
    super(`The identity assertion was refused: ${reason}`);
    this.name = 'IdJagError';
  }
}

/** The claims of a verified ID-JAG this server uses. */
export interface IdJagClaims extends JWTPayload {
  iss: string;
  sub: string;
  client_id: string;
  jti: string;
  scope?: string;
  resource?: string | string[];
  email?: string;
  name?: string;
  tenant?: string;
  cnf?: { jkt?: string };
}

export interface IdJagCheck {
  /** The ID-JAG (the request's `assertion`). */
  assertion: string;
  /** This authorization server's issuer identifier: the one value the ID-JAG's `aud` may hold. */
  audience: string;
  /** The client the token request authenticated: the ID-JAG's `client_id` must name it. */
  clientId: string;
  /** Whether the ID-JAG's `resource`, when it names one, is this MCP server. */
  isThisResource(resource: string): boolean;
}

/** Verifies ID-JAGs from the configured issuers, keeping each issuer's key set. */
export class IdJagVerifier {
  private readonly keySets = new Map<string, JWTVerifyGetKey>();

  constructor(private readonly options: IdJagOptions) {}

  /** The configured issuer an ID-JAG names, for its `subjectPrefix`. */
  issuerConfig(issuer: string): IdJagIssuerConfig | undefined {
    return this.options.issuers.find((candidate) => candidate.issuer === issuer);
  }

  /**
   * The access token's subject for a verified ID-JAG: its `sub` after its issuer's `subjectPrefix`. Undefined when an
   * issuer without a prefix names a subject that starts with another issuer's prefix, so no two users share one.
   */
  subjectOf(claims: Pick<IdJagClaims, 'iss' | 'sub'>): string | undefined {
    const prefix = this.issuerConfig(claims.iss)?.subjectPrefix ?? '';
    const subject = `${prefix}${claims.sub}`;
    const posesAsAnother = this.options.issuers.some(
      ({ issuer, subjectPrefix }) =>
        issuer !== claims.iss && !!subjectPrefix && subjectPrefix !== prefix && subject.startsWith(subjectPrefix),
    );
    return posesAsAnother ? undefined : subject;
  }

  /**
   * Verify an ID-JAG (draft §4.4.1): `typ` `oauth-id-jag+jwt`, an asymmetric signature by a trusted issuer's key,
   * `aud` exactly this server's issuer, `exp`, `iat`, `jti`, `sub` and a `client_id` naming the authenticated
   * client, a `resource`, if any, naming this server, and a `tenant`, if any, its issuer may name. It may be
   * presented again until it expires (§4.4.3).
   *
   * @throws IdJagError naming the check that refused it
   */
  async verify(check: IdJagCheck): Promise<IdJagClaims> {
    const { assertion } = check;
    if (!assertion || assertion.length > MAX_ASSERTION_LENGTH) throw new IdJagError('malformed');
    const jose = await loadJose();

    let unverified: JWTPayload;
    try {
      unverified = jose.decodeJwt(assertion);
    } catch {
      throw new IdJagError('malformed');
    }
    const issuer = typeof unverified.iss === 'string' ? this.issuerConfig(unverified.iss) : undefined;
    if (!issuer) throw new IdJagError('untrusted_issuer');

    let payload: JWTPayload;
    try {
      ({ payload } = await jose.jwtVerify(assertion, await this.keysOf(issuer), {
        algorithms: ID_JAG_SIGNING_ALGORITHMS,
        typ: ID_JAG_JWT_TYPE,
        issuer: issuer.issuer,
        requiredClaims: ['exp', 'iat', 'jti', 'sub', 'aud'],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      }));
    } catch (error) {
      throw new IdJagError(refusalFor(error));
    }

    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (audiences.length !== 1 || audiences[0] !== check.audience) throw new IdJagError('wrong_audience');
    if (!nonEmpty(payload.sub) || !nonEmpty(payload.jti) || !nonEmpty(payload['client_id'])) {
      throw new IdJagError('missing_claim');
    }
    if (payload['client_id'] !== check.clientId) throw new IdJagError('client_mismatch');
    const resources = payload['resource'] === undefined ? [] : [payload['resource']].flat();
    if (resources.some((resource) => typeof resource !== 'string' || !check.isThisResource(resource))) {
      throw new IdJagError('wrong_resource');
    }
    if (payload['tenant'] !== undefined && !this.mayNameTenant(issuer, payload['tenant'])) {
      throw new IdJagError('wrong_tenant');
    }
    return payload as IdJagClaims;
  }

  /** Whether `issuer` may name `tenant`: one it lists, or any when it is the only issuer and lists none. */
  private mayNameTenant(issuer: IdJagIssuerConfig, tenant: unknown): boolean {
    if (!nonEmpty(tenant)) return false;
    if (issuer.tenants !== undefined) return issuer.tenants.includes(tenant);
    return this.options.issuers.length === 1;
  }

  private async keysOf(issuer: IdJagIssuerConfig): Promise<JWTVerifyGetKey> {
    const cached = this.keySets.get(issuer.issuer);
    if (cached) return cached;
    const jose = await loadJose();
    if (!issuer.jwks && !isSecureIdJagUrl(issuer.jwksUri ?? '')) throw new IdJagError('untrusted_issuer');
    const keys = issuer.jwks
      ? jose.createLocalJWKSet(issuer.jwks)
      : jose.createRemoteJWKSet(new URL(issuer.jwksUri ?? ''));
    this.keySets.set(issuer.issuer, keys);
    return keys;
  }
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function refusalFor(error: unknown): IdJagRefusal {
  const { code, claim } = error as { code?: string; claim?: string };
  if (code === 'ERR_JWT_EXPIRED') return 'expired';
  if (code === 'ERR_JWT_CLAIM_VALIDATION_FAILED') return claim === 'typ' ? 'wrong_type' : 'missing_claim';
  if (code === 'ERR_JWS_INVALID' || code === 'ERR_JWT_INVALID') return 'malformed';
  return 'invalid_signature';
}
