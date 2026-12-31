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
import { assertionGrantCacheKey } from '../assertion-grants/assertion-grants.lookup';
import type {
  AssertionGrantEntryFields,
  AssertionGrantsOptions,
  IdJagGrantEntry,
} from '../assertion-grants/assertion-grants.types';
import { wagTimeRefusal } from '../assertion-grants/wag/wag.claims';
import { WAG_SIGNING_ALGORITHMS } from '../assertion-grants/wag/wag.constants';
import { WagKeySource, type WagKeyEntry, type WagKeySourceDeps } from '../assertion-grants/wag/wag.keys';
import { WagError } from '../assertion-grants/wag/wag.refusals';
import { loadJose } from '../jwks/jose.loader';
import { normalizeIssuer } from '../jwks/jwks.utils';
import { assertedClaimsOf, IdJagClaimError, type AssertedClaims } from './id-jag.claims';
import { isSecureIdJagUrl } from './id-jag.config';
import {
  ID_JAG_CLOCK_TOLERANCE_SECONDS,
  ID_JAG_DEFAULT_MAX_ASSERTION_LIFETIME_SECONDS,
  ID_JAG_JWT_TYPE,
} from './id-jag.constants';
import { IdJagIssuerLookupError, IdJagIssuers, type FoundIdJagEntry } from './id-jag.entries';
import { idJagTenantFor, isIdJagEntry } from './id-jag.token';

export * from './id-jag.config';
export * from './id-jag.constants';

/** The refusals a client is told by name; see {@link IdJagRefusal}. */
const REFUSALS_NAMED_TO_CLIENTS = [
  'malformed',
  'wrong_type',
  'untrusted_issuer',
  'invalid_signature',
  'expired',
  'wrong_audience',
  'missing_claim',
  'client_mismatch',
  'wrong_resource',
  'wrong_tenant',
  'unsupported_algorithm',
  'unsupported_header',
] as const;

/** The refusals only the server log names: the client learns that its ID-JAG was refused. */
type IdJagLoggedRefusal =
  | 'issued_in_future'
  | 'lifetime_exceeded'
  | 'key_fetch_failed'
  | 'already_used'
  | 'use_not_recorded'
  | 'key_not_proven'
  | 'reserved_subject'
  | 'invalid_claim'
  | 'issuer_not_resolved'
  | 'person_not_resolved';

/** What a client is told of an ID-JAG it may not learn more about. */
export const ID_JAG_REFUSED_DESCRIPTION = 'The identity assertion was refused';

/** What a client is told of a refusal that is not named to it, where that says more than that it was refused. */
const REFUSAL_TEXTS: Partial<Record<IdJagRefusal, string>> = {
  key_not_proven: 'The identity assertion is bound to a key the request did not prove',
  reserved_subject: 'The identity assertion names a reserved subject',
};

/** Why an ID-JAG was refused; the token endpoint answers each with `invalid_grant`. */
export type IdJagRefusal = (typeof REFUSALS_NAMED_TO_CLIENTS)[number] | IdJagLoggedRefusal;

/** A refused ID-JAG: `message` is what the client is told, `reason` and `cause` are for the server log. */
export class IdJagError extends Error {
  constructor(
    readonly reason: IdJagRefusal,
    options?: { cause?: unknown },
  ) {
    const isNamed = (REFUSALS_NAMED_TO_CLIENTS as readonly string[]).includes(reason);
    const text = REFUSAL_TEXTS[reason] ?? ID_JAG_REFUSED_DESCRIPTION;
    super(isNamed ? `${text}: ${reason}` : text, options);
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

/** A verified ID-JAG, the entry whose keys verified it, and the tenant that entry puts its person in. */
export interface IdJagVerification {
  claims: IdJagClaims;
  entry: IdJagGrantEntry;
  /** What tokens issued under the entry name it by. */
  key: string;
  tenant?: string;
  /** What else it says of the person, each claim of its type and size. */
  asserted: AssertedClaims;
}

/** An ID-JAG as read before its signature is checked: claims nothing vouches for yet, and the entry its `iss` names. */
export interface UnverifiedIdJag {
  claims: JWTPayload;
  /** Undefined when no entry takes it: {@link IdJagVerifier.verify} refuses it as `untrusted_issuer`. */
  found: FoundIdJagEntry | undefined;
}

/** The entries of `auth.assertionGrants`: the verifier reads only those of the `id-jag` profile. */
export interface IdJagEntries {
  issuers: readonly AssertionGrantEntryFields[];
  resolveIssuer?: AssertionGrantsOptions['resolveIssuer'];
  resolvePerson?: AssertionGrantsOptions['resolvePerson'];
}

/** Verifies ID-JAGs from the `id-jag` entries, keeping each entry's key set under its own cache key. */
export class IdJagVerifier {
  private readonly keySets = new Map<string, JWTVerifyGetKey>();

  constructor(
    private readonly issuers: IdJagIssuers,
    /** The network pieces and clock of `discovery`, replaced in tests only. */
    private readonly deps: WagKeySourceDeps = {},
  ) {}

  /** The token's subject: `sub` after the entry's prefix; undefined when it takes `wag:` or another entry's prefix. */
  subjectOf(entry: IdJagGrantEntry, sub: string): string | undefined {
    const prefix = entry.subjectPrefix ?? '';
    const subject = `${prefix}${sub}`;
    if (isWorkloadSubject(subject)) return undefined;
    const posesAsAnother = this.issuers.entries.some(
      (other) =>
        other !== entry &&
        !!other.subjectPrefix &&
        other.subjectPrefix !== prefix &&
        subject.startsWith(other.subjectPrefix),
    );
    return posesAsAnother ? undefined : subject;
  }

  /**
   * Read an ID-JAG without checking its signature: enough to refuse a request before any key is fetched. An issuer that
   * is not configured is asked for only when the ID-JAG is for this server, `clientId` and now.
   */
  async read(assertion: string, expected: Pick<IdJagCheck, 'audience' | 'clientId'>): Promise<UnverifiedIdJag> {
    const headerCheck = await checkAssertionHeader(assertion);
    if ('refusal' in headerCheck) throw new IdJagError(refusalOfHeader(headerCheck.refusal));
    if (headerCheck.header.profile !== ID_JAG_PROFILE) throw new IdJagError('wrong_type');
    const jose = await loadJose();
    let claims: JWTPayload;
    try {
      claims = jose.decodeJwt(assertion);
    } catch {
      throw new IdJagError('malformed');
    }
    return { claims, found: await this.foundFor(claims, expected) };
  }

  /**
   * Verify an ID-JAG (draft §4.4.1) under its one entry's keys. Whether it was presented before is not checked here:
   * see `IdJagRedeemer`, which records its use once every check passed.
   */
  async verify(check: IdJagCheck): Promise<IdJagVerification> {
    const { found } = await this.read(check.assertion, check);
    if (!found) throw new IdJagError('untrusted_issuer');
    const { entry, key } = found;
    const jose = await loadJose();

    let payload: JWTPayload;
    try {
      ({ payload } = await jose.jwtVerify(check.assertion, await this.keysOf(found), {
        algorithms: [...ASSERTION_SIGNING_ALGORITHMS],
        typ: ID_JAG_JWT_TYPE,
        issuer: entry.issuer,
        requiredClaims: ['exp', 'iat', 'jti', 'sub', 'aud'],
        clockTolerance: ID_JAG_CLOCK_TOLERANCE_SECONDS,
        currentDate: new Date(this.now()),
      }));
    } catch (error) {
      throw new IdJagError(refusalFor(error), { cause: error });
    }
    if (!isOnly(payload.aud, check.audience)) throw new IdJagError('wrong_audience');
    if (!nonEmpty(payload.sub) || !nonEmpty(payload.jti) || !nonEmpty(payload['client_id'])) {
      throw new IdJagError('missing_claim');
    }
    const timeRefusal = this.timeRefusal(entry, payload);
    if (timeRefusal) throw new IdJagError(timeRefusal);
    if (payload['client_id'] !== check.clientId) throw new IdJagError('client_mismatch');
    const resources = payload['resource'] === undefined ? [] : [payload['resource']].flat();
    if (resources.some((resource) => typeof resource !== 'string' || !check.isThisResource(resource))) {
      throw new IdJagError('wrong_resource');
    }
    const tenant = idJagTenantFor(entry, payload);
    if ('refusal' in tenant) throw new IdJagError(tenant.refusal);
    return {
      claims: payload as IdJagClaims,
      entry,
      key,
      asserted: this.assertedOf(entry, payload, check.audience),
      ...(tenant.tenant !== undefined && { tenant: tenant.tenant }),
    };
  }

  private assertedOf(entry: IdJagGrantEntry, payload: JWTPayload, ownIssuer: string): AssertedClaims {
    const { issuer, samlIssuer } = entry;
    try {
      return assertedClaimsOf(payload, {
        provider: normalizeIssuer(issuer),
        ownIssuer,
        samlIssuer,
        nowSeconds: this.now() / 1000,
      });
    } catch (error) {
      if (error instanceof IdJagClaimError) throw new IdJagError('invalid_claim', { cause: error });
      throw error;
    }
  }

  /** Why the lifetime of an ID-JAG is refused: too long for its entry, or issued later than now. */
  private timeRefusal(entry: IdJagGrantEntry, { exp, iat }: JWTPayload): IdJagRefusal | undefined {
    const wholeSeconds = (value: unknown) => (typeof value === 'number' ? Math.floor(value) : value);
    const refusal = wagTimeRefusal(
      { exp: wholeSeconds(exp), iat: wholeSeconds(iat) },
      {
        now: Math.floor(this.now() / 1000),
        maxAssertionLifetimeSeconds: entry.maxAssertionLifetimeSeconds ?? ID_JAG_DEFAULT_MAX_ASSERTION_LIFETIME_SECONDS,
        toleranceSeconds: ID_JAG_CLOCK_TOLERANCE_SECONDS,
      },
    );
    if (refusal === undefined || refusal === 'expired' || refusal === 'lifetime_exceeded') return refusal;
    return refusal === 'iat_in_future' ? 'issued_in_future' : 'missing_claim';
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The entry of the claims' `iss`, configured or answered by the host; undefined without one. */
  private async foundFor(
    { iss, aud, exp, client_id: clientId }: JWTPayload,
    expected: Pick<IdJagCheck, 'audience' | 'clientId'>,
  ): Promise<FoundIdJagEntry | undefined> {
    if (typeof iss !== 'string') return undefined;
    const configured = this.issuers.configuredEntry(iss);
    if (configured) return configured;
    const isCurrent = typeof exp === 'number' && exp + ID_JAG_CLOCK_TOLERANCE_SECONDS > this.now() / 1000;
    if (!isOnly(aud, expected.audience) || clientId !== expected.clientId || !isCurrent) return undefined;
    try {
      return await this.issuers.find(iss);
    } catch (error) {
      if (!(error instanceof IdJagIssuerLookupError)) throw error;
      throw new IdJagError('issuer_not_resolved', { cause: error });
    }
  }

  private async keysOf({ entry, position = 0, keys: answeredKeys }: FoundIdJagEntry): Promise<JWTVerifyGetKey> {
    if (answeredKeys) return answeredKeys;
    const cacheKey = assertionGrantCacheKey(entry, position);
    const cached = this.keySets.get(cacheKey);
    if (cached) return cached;
    const keys = await this.keySourceOf(entry);
    this.keySets.set(cacheKey, keys);
    return keys;
  }

  private async keySourceOf(entry: IdJagGrantEntry): Promise<JWTVerifyGetKey> {
    const jose = await loadJose();
    if (entry.jwks) return jose.createLocalJWKSet(entry.jwks);
    if (entry.discovery === true && entry.jwksUri === undefined) {
      return this.fetchedKeysOf({ issuer: entry.issuer, discovery: true }, entry.issuer);
    }
    if (!isSecureIdJagUrl(entry.jwksUri ?? '')) throw new IdJagError('untrusted_issuer');
    return this.fetchedKeysOf({ issuer: entry.issuer, jwksUri: entry.jwksUri }, entry.jwksUri ?? '');
  }

  /** The keys at an address, or the one the issuer's metadata names: only public addresses its hosts resolve to. */
  private fetchedKeysOf(source: Pick<WagKeyEntry, 'issuer' | 'jwksUri' | 'discovery'>, address: string) {
    // A local identity provider is configured by its own http loopback address; no other one reaches this machine
    const allowLoopback = isSecureIdJagUrl(address) && new URL(address).protocol === 'http:';
    const context = allowLoopback ? { production: false } : {};
    const algorithms = [...WAG_SIGNING_ALGORITHMS];
    return new WagKeySource({ ...source, allowLoopback, algorithms }, context, this.deps).getKey;
  }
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

/** Whether an `aud` names `audience` and nobody else, as text or as a list of one. */
function isOnly(aud: JWTPayload['aud'], audience: string): boolean {
  const named = Array.isArray(aud) ? aud : [aud];
  return named.length === 1 && named[0] === audience;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function refusalFor(error: unknown): IdJagRefusal {
  if (error instanceof IdJagError) return error.reason;
  if (error instanceof WagError) {
    return error.reason === 'key_fetch_failed' ? 'key_fetch_failed' : 'unsupported_algorithm';
  }
  const { code, claim } = error as { code?: string; claim?: string };
  if (code === 'ERR_JWT_EXPIRED') return 'expired';
  if (code === 'ERR_JWT_CLAIM_VALIDATION_FAILED') return claim === 'typ' ? 'wrong_type' : 'missing_claim';
  if (code === 'ERR_JWS_INVALID' || code === 'ERR_JWT_INVALID') return 'malformed';
  // What fetching a `jwksUri` fails with: a timeout, an answer that is no key set, or an error of `fetch` itself
  if (code === undefined || code === 'ERR_JWKS_TIMEOUT' || code === 'ERR_JOSE_GENERIC') return 'key_fetch_failed';
  return 'invalid_signature';
}
