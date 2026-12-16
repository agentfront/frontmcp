/**
 * Identity Assertion JWT Authorization Grants (ID-JAG, draft-ietf-oauth-identity-assertion-authz-grant), as the MCP
 * Enterprise-Managed Authorization extension (SEP-990) profiles them: an enterprise identity provider vouches for a
 * user, and this authorization server issues an access token for its MCP server without a sign-in.
 */
import type { JWTPayload, JWTVerifyGetKey } from 'jose';

import { isWorkloadSubject } from '../assertion-grants/assertion-grants.config';
import { ID_JAG_PROFILE } from '../assertion-grants/assertion-grants.constants';
import {
  ASSERTION_SIGNING_ALGORITHMS,
  checkAssertionHeader,
  type AssertionHeaderRefusal,
} from '../assertion-grants/assertion-grants.header';
import { assertionGrantCacheKey, findAssertionGrantEntry } from '../assertion-grants/assertion-grants.lookup';
import type { AssertionGrantEntryFields, IdJagGrantEntry } from '../assertion-grants/assertion-grants.types';
import { loadJose } from '../jwks/jose.loader';
import { isSecureIdJagUrl } from './id-jag.config';
import { ID_JAG_JWT_TYPE } from './id-jag.constants';

export * from './id-jag.config';
export * from './id-jag.constants';

const CLOCK_TOLERANCE_SECONDS = 30;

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
  | 'wrong_tenant'
  | 'unsupported_algorithm'
  | 'unsupported_header';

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

/** A verified ID-JAG and the entry whose keys verified it. */
export interface IdJagVerification {
  claims: IdJagClaims;
  entry: IdJagGrantEntry;
}

/** The entries of `auth.assertionGrants`: the verifier reads only those of the `id-jag` profile. */
export interface IdJagEntries {
  issuers: readonly AssertionGrantEntryFields[];
}

/** Verifies ID-JAGs from the `id-jag` entries, keeping each entry's key set under its own cache key. */
export class IdJagVerifier {
  private readonly keySets = new Map<string, JWTVerifyGetKey>();
  private readonly idJagEntries: readonly IdJagGrantEntry[];

  constructor(private readonly options: IdJagEntries) {
    this.idJagEntries = options.issuers.filter(isIdJagEntry);
  }

  /** The token's subject: `sub` after the entry's prefix; undefined when it takes `wag:` or another entry's prefix. */
  subjectOf(entry: IdJagGrantEntry, sub: string): string | undefined {
    const prefix = entry.subjectPrefix ?? '';
    const subject = `${prefix}${sub}`;
    if (isWorkloadSubject(subject)) return undefined;
    const posesAsAnother = this.idJagEntries.some(
      (other) =>
        other !== entry &&
        !!other.subjectPrefix &&
        other.subjectPrefix !== prefix &&
        subject.startsWith(other.subjectPrefix),
    );
    return posesAsAnother ? undefined : subject;
  }

  /** Verify an ID-JAG (draft §4.4.1) under its one entry's keys; it may be presented again until it expires. */
  async verify(check: IdJagCheck): Promise<IdJagVerification> {
    const { assertion } = check;
    const headerCheck = await checkAssertionHeader(assertion);
    if ('refusal' in headerCheck) throw new IdJagError(refusalOfHeader(headerCheck.refusal));
    if (headerCheck.header.profile !== ID_JAG_PROFILE) throw new IdJagError('wrong_type');
    const jose = await loadJose();

    let unverified: JWTPayload;
    try {
      unverified = jose.decodeJwt(assertion);
    } catch {
      throw new IdJagError('malformed');
    }
    const found = this.entryFor(unverified);

    let payload: JWTPayload;
    try {
      ({ payload } = await jose.jwtVerify(assertion, await this.keysOf(found.entry, found.position), {
        algorithms: [...ASSERTION_SIGNING_ALGORITHMS],
        typ: ID_JAG_JWT_TYPE,
        issuer: found.entry.issuer,
        requiredClaims: ['exp', 'iat', 'jti', 'sub', 'aud'],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      }));
    } catch (error) {
      throw new IdJagError(refusalFor(error));
    }
    if (this.entryFor(payload).entry !== found.entry) throw new IdJagError('untrusted_issuer');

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
    if (payload['tenant'] !== undefined && !this.mayNameTenant(found.entry, payload['tenant'])) {
      throw new IdJagError('wrong_tenant');
    }
    return { claims: payload as IdJagClaims, entry: found.entry };
  }

  /** The one `id-jag` entry on the claims' `iss`, and its position among all entries. */
  private entryFor(claims: JWTPayload): { entry: IdJagGrantEntry; position: number } {
    const found = findAssertionGrantEntry(this.options.issuers, ID_JAG_PROFILE, claims);
    if ('refusal' in found || !isIdJagEntry(found.entry)) throw new IdJagError('untrusted_issuer');
    return { entry: found.entry, position: found.position };
  }

  /** Whether `entry` may name `tenant`: one it lists, or any when it is the only `id-jag` entry and lists none. */
  private mayNameTenant(entry: IdJagGrantEntry, tenant: unknown): boolean {
    if (!nonEmpty(tenant)) return false;
    if (entry.tenants !== undefined) return entry.tenants.includes(tenant);
    return this.idJagEntries.length === 1;
  }

  private async keysOf(entry: IdJagGrantEntry, position: number): Promise<JWTVerifyGetKey> {
    const cacheKey = assertionGrantCacheKey(entry, position);
    const cached = this.keySets.get(cacheKey);
    if (cached) return cached;
    const jose = await loadJose();
    if (!entry.jwks && !isSecureIdJagUrl(entry.jwksUri ?? '')) throw new IdJagError('untrusted_issuer');
    const keys = entry.jwks
      ? jose.createLocalJWKSet(entry.jwks)
      : jose.createRemoteJWKSet(new URL(entry.jwksUri ?? ''));
    this.keySets.set(cacheKey, keys);
    return keys;
  }
}

function isIdJagEntry(entry: AssertionGrantEntryFields): entry is IdJagGrantEntry {
  return entry.profile === ID_JAG_PROFILE;
}

/** The `error_description` for an ID-JAG sent to a server with no id-jag entry. */
export const ID_JAG_NOT_REDEEMED_DESCRIPTION = 'This server does not redeem ID-JAGs';

/** Whether a configured issuer entry redeems ID-JAGs; without one an ID-JAG is refused before client authentication. */
export function redeemsIdJags(issuers: readonly AssertionGrantEntryFields[]): boolean {
  return issuers.some(isIdJagEntry);
}

function refusalOfHeader(refusal: AssertionHeaderRefusal): IdJagRefusal {
  return refusal === 'untyped' ? 'wrong_type' : refusal;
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
