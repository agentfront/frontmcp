import type { JWTPayload } from 'jose';

import { randomUUID, sha256Base64url } from '@frontmcp/utils';

import { assertionGrantTenantsOf } from '../assertion-grants/assertion-grants.tenants';
import type {
  AssertionGrantsOptions,
  IdJagGrantEntry,
  ResolvedPerson,
} from '../assertion-grants/assertion-grants.types';
import { otherMeaningOf } from '../assertion-grants/tenant-claim';
import { wagLogValue, wagReplayTtlSeconds } from '../assertion-grants/wag/wag.redemption';
import { wagTenantClaimFor } from '../assertion-grants/wag/wag.setup';
import { claimWagKey, type WagStore } from '../assertion-grants/wag/wag.store';
import { isAnonymousSubject, resolveTenant, type TenantResolver } from '../authorities/authorities.context';
import type { AuthoritiesClaimsMapping } from '../authorities/authorities.profiles';
import type { AuthLogger } from '../common/auth-logger.interface';
import { UNLISTED_TENANT_MESSAGE } from '../utils/issuer-tenants';
import { grantScopes } from '../utils/scope-grant.utils';
import {
  ID_JAG_REFUSED_DESCRIPTION,
  IdJagError,
  IdJagVerifier,
  type IdJagClaims,
  type IdJagRefusal,
  type IdJagVerification,
} from './id-jag';
import { isSharedAudTenant } from './id-jag.config';
import { ID_JAG_CLOCK_TOLERANCE_SECONDS, ID_JAG_MAX_ACCESS_TOKEN_TTL_SECONDS } from './id-jag.constants';
import type { IdJagIssuers } from './id-jag.entries';
import { idJagTokenTenantOf } from './id-jag.people';
import { askForPerson, PersonResolverError } from './id-jag.resolvers';
import { hostsPerson, idJagAccessTokenClaims, providersPerson } from './id-jag.token';

/** Where a used ID-JAG is recorded: `id-jag-jti:<sha256 of its issuer and jti>`. */
const REPLAY_KEY_PREFIX = 'id-jag-jti:';

/** An OAuth error of the token endpoint. */
export interface IdJagTokenError {
  error: string;
  error_description: string;
}

/** A token request that redeems an ID-JAG. */
export interface IdJagRedemptionRequest {
  assertion: string;
  /** The client the request names, which the ID-JAG's `client_id` must be. */
  clientId: string;
  requestedScopes: readonly string[];
  /** The request's `resource` parameter as it arrived: absent, or one or several values. */
  resource?: unknown;
  /** Whether a resource identifier is this server, as its authorization endpoint compares them. */
  isThisResource(resource: string): boolean;
  /** This authorization server's issuer: the ID-JAG's `aud` and the token's `iss`. */
  issuer: string;
  /** This server's resource: the token's `aud`. */
  audience: string;
  /** The thumbprint of the DPoP key the request proved. */
  dpopJkt?: string;
}

/** How the client of a request is authenticated: as registered here, or by the document its `client_id` points to. */
export interface IdJagClientCheck {
  /**
   * Whether the client's keys and grants are in a document at the URL the request names. It is fetched only once a
   * trusted provider's signature vouches for the client.
   */
  readsDocument: boolean;
  /** Whether the request brings anything that could authenticate the client. */
  presentsCredentials: boolean;
  /** Whether the client authenticated; an error for a client that may not redeem an ID-JAG or failed to. */
  authenticate(): Promise<{ authenticated: boolean } | IdJagTokenError>;
}

/** What a redeemer reads from the server's options. */
export interface IdJagRedeemerOptions {
  grants: AssertionGrantsOptions;
  /** `allowedScopes`: the scopes any token may carry. */
  allowedScopes?: readonly string[];
  /** `auth.tenant`. */
  tenant?: TenantResolver;
  /** `auth.tenantRequired`: whether the server refuses a token that names no tenant (default: with `tenant`). */
  tenantRequired?: boolean;
  /** The issuer whose people are the server's own (remote mode's provider), known once the server is ready. */
  ownIssuer?: () => string | undefined;
  /** The issuer as a provider that people of this server sign in through names them with it; undefined for none. */
  signInIssuer?: (issuer: string) => string | undefined;
  /** Whether each request with a token of `entry` may be in this tenant, for a user such a provider names. */
  mayNameTenant?: (issuer: string, tenant: string, entry: IdJagGrantEntry) => boolean;
  /** `authorities.claimsMapping`: the claims rules read roles, permissions and the user from carry no tenant. */
  claimsMapping?: AuthoritiesClaimsMapping;
  /** Whether incremental authorization is on, so tokens carry `authorized_apps`. */
  incrementalAuth: boolean;
}

/** The pieces a redeemer uses. */
export interface IdJagRedeemerDeps {
  logger: AuthLogger;
  /** The entries, shared with the check of the tokens issued under them. */
  issuers: IdJagIssuers;
  /** Where used ID-JAGs are recorded, once for every instance; it rejects while it is not ready. */
  store: () => Promise<WagStore>;
  /** Signs an access token's claims, `iss`, `aud`, `iat`, `exp` and `jti` included. */
  sign: (claims: Record<string, unknown>) => Promise<string>;
  /** The issuing-server claim of this server's tokens. */
  issuingServer: Readonly<Record<string, unknown>>;
  /** Whether a subject is one no person signs in under. */
  isReservedSubject: (subject: string) => boolean;
  now?: () => number;
}

/** A token response for an ID-JAG: no refresh token, as the client asks its identity provider for a new ID-JAG. */
export interface IdJagTokenResponse {
  access_token: string;
  token_type: 'Bearer' | 'DPoP';
  expires_in: number;
  scope?: string;
  /** The resource the token is for (draft §4.4.1): this server, whether the ID-JAG names it or no resource. */
  resource: string;
}

const INVALID_CLIENT: IdJagTokenError = {
  error: 'invalid_client',
  error_description: 'Client authentication failed',
};

/** The answer for a person the host has no account for; the client may show it, so it says nothing of an account. */
const NO_ACCESS: IdJagTokenError = {
  error: 'access_denied',
  error_description: 'Access to this server was denied',
};

/** The refusals this server or its host caused, which its operator has to look at. */
const OWN_FAILURES: readonly IdJagRefusal[] = [
  'use_not_recorded',
  'key_fetch_failed',
  'issuer_not_resolved',
  'person_not_resolved',
];

/**
 * The refusals that tell whether an issuer has an entry, as long as no signature of it was verified: that it has none,
 * and what its keys say to a signature or an algorithm that is not theirs.
 */
const ISSUER_REFUSALS: ReadonlySet<IdJagRefusal> = new Set<IdJagRefusal>([
  'untrusted_issuer',
  'invalid_signature',
  'unsupported_algorithm',
  'malformed',
]);

/** An answer that is not the text of an {@link IdJagError}, on its way to the response. */
class TokenErrorAnswer extends Error {
  constructor(readonly answer: IdJagTokenError) {
    super(answer.error);
    this.name = 'TokenErrorAnswer';
  }
}

/**
 * Redeems ID-JAGs at the token endpoint. The order is what keeps a stranger's request cheap and an ID-JAG single-use:
 * read it, authenticate a client registered here, verify it under its issuer's keys, only then fetch the document of a
 * client known by its URL, ask the host whose user the person is, and record its use after every other check, right
 * before the token is signed.
 */
export class IdJagRedeemer {
  private readonly verifier: IdJagVerifier;
  private readonly now: () => number;

  constructor(
    private readonly options: IdJagRedeemerOptions,
    private readonly deps: IdJagRedeemerDeps,
  ) {
    // Read at each call, not kept from the start: a clock replaced later counts too
    this.now = deps.now ?? (() => Date.now());
    this.verifier = new IdJagVerifier(deps.issuers, { now: this.now });
  }

  /** Redeem one ID-JAG. A refusal tells the client no more than its OAuth error; the log has the reason. */
  async redeem(
    request: IdJagRedemptionRequest,
    client: IdJagClientCheck,
  ): Promise<IdJagTokenResponse | IdJagTokenError> {
    try {
      return await this.redeemChecked(request, client);
    } catch (error) {
      if (error instanceof TokenErrorAnswer) return error.answer;
      if (!(error instanceof IdJagError)) throw error;
      this.logRefusal(error, request);
      return { error: 'invalid_grant', error_description: error.message };
    }
  }

  private async redeemChecked(request: IdJagRedemptionRequest, client: IdJagClientCheck): Promise<IdJagTokenResponse> {
    this.refuseOtherResource(request);
    // A client registered here authenticates before any key is fetched for it
    let isAuthenticated = client.readsDocument ? client.presentsCredentials : await this.authenticate(client);
    const unverified = await this.verifier.read(request.assertion, {
      audience: request.issuer,
      clientId: request.clientId,
    });
    this.refuseUnproven(unverified.found?.entry, unverified.claims, isAuthenticated, request);
    if (unverified.claims['client_id'] !== request.clientId) throw new IdJagError('client_mismatch');

    const verified = await this.verify(request, isAuthenticated && !client.readsDocument);
    const { entry, claims } = verified;
    if (client.readsDocument) isAuthenticated = await this.authenticate(client);
    // Again for a registered client too: the host may have answered another entry since the ID-JAG was read
    this.refuseUnproven(entry, claims, isAuthenticated, request);
    if (claims.cnf !== undefined && !provesKeyOf(claims, request.dpopJkt)) throw new IdJagError('key_not_proven');

    const grantable = this.scopesOf(claims, request.requestedScopes);
    const person = await this.personOf(verified, request, grantable);
    const scopes = person?.scopes ? grantable.filter((scope) => person.scopes?.includes(scope)) : grantable;
    this.refuseNoScope(claims, scopes, request);
    const tokenClaims = this.tokenClaimsOf(verified, request, scopes, person);
    await this.recordUse(entry, claims);
    this.refuseExpired(claims);
    return this.issue(entry, tokenClaims, scopes, request);
  }

  /** A client that did not authenticate yet is not told whether an issuer has an entry here: any may send any text. */
  private async verify(request: IdJagRedemptionRequest, isAuthenticated: boolean): Promise<IdJagVerification> {
    try {
      return await this.verifier.verify({
        assertion: request.assertion,
        audience: request.issuer,
        clientId: request.clientId,
        isThisResource: request.isThisResource,
      });
    } catch (error) {
      if (isAuthenticated || !(error instanceof IdJagError) || !ISSUER_REFUSALS.has(error.reason)) throw error;
      this.logRefusal(error, request);
      throw new TokenErrorAnswer({ error: 'invalid_grant', error_description: ID_JAG_REFUSED_DESCRIPTION });
    }
  }

  private async authenticate(client: IdJagClientCheck): Promise<boolean> {
    const result = await client.authenticate();
    if ('error' in result) throw new TokenErrorAnswer(result);
    return result.authenticated;
  }

  /** Every `resource` the request names must be this server (RFC 8707 §2). */
  private refuseOtherResource({ resource, isThisResource }: IdJagRedemptionRequest): void {
    if (resource === undefined) return;
    const named: unknown[] = Array.isArray(resource) ? resource : [resource];
    if (named.every((value) => typeof value === 'string' && isThisResource(value))) return;
    this.deps.logger.warn('Identity assertion refused at token endpoint: the resource parameter names another server');
    throw new TokenErrorAnswer({
      error: 'invalid_target',
      error_description: 'Resource parameter does not match server URI',
    });
  }

  /**
   * Refuse a client that did not authenticate, unless it proves the key its ID-JAG is bound to (draft §4.4, §9.11) or
   * the entry admits public clients. It is decided on the unverified claims first, so such a request fetches nothing,
   * and it is answered alike whether the issuer has an entry or not.
   */
  private refuseUnproven(
    entry: IdJagGrantEntry | undefined,
    claims: JWTPayload,
    isAuthenticated: boolean,
    { dpopJkt }: IdJagRedemptionRequest,
  ): void {
    if (isAuthenticated || entry?.allowPublicClients === true || provesKeyOf(claims, dpopJkt)) return;
    this.deps.logger.warn(
      'Client authentication failed at token endpoint (jwt-bearer): the client did not authenticate, and the ID-JAG ' +
        'is not bound to a key it proved. auth.assertionGrants allowPublicClients on the entry accepts such clients',
      { issuer: wagLogValue(claims.iss), hasEntry: entry !== undefined },
    );
    throw new TokenErrorAnswer(INVALID_CLIENT);
  }

  /** The ID-JAG's scopes within `allowedScopes`, and within those the request asks for when it asks for any. */
  private scopesOf(claims: IdJagClaims, requested: readonly string[]): string[] {
    const asserted = typeof claims.scope === 'string' ? claims.scope.split(' ') : [];
    const granted = grantScopes(asserted, this.options.allowedScopes);
    return requested.length === 0 ? granted : granted.filter((scope) => requested.includes(scope));
  }

  /**
   * Refuse a request for scopes of which the ID-JAG's give none (RFC 6749 §5.2), while the ID-JAG is unused: a response
   * cannot say that a token has none. One whose provider names no scopes gives a token without any, whatever is asked.
   */
  private refuseNoScope(
    { scope }: IdJagClaims,
    granted: readonly string[],
    { requestedScopes, clientId }: IdJagRedemptionRequest,
  ): void {
    if (requestedScopes.length === 0 || granted.length > 0 || typeof scope !== 'string' || scope === '') return;
    this.deps.logger.warn(
      'Identity assertion refused at token endpoint: it gives none of the requested scopes, or auth.allowedScopes or ' +
        'resolvePerson leaves none of them',
      { client: wagLogValue(clientId) },
    );
    throw new TokenErrorAnswer({
      error: 'invalid_scope',
      error_description: 'None of the requested scopes can be granted',
    });
  }

  /** The user of this server the host names for the person; undefined when they stay a user of their provider. */
  private async personOf(
    { entry, claims, tenant, asserted }: IdJagVerification,
    { clientId }: IdJagRedemptionRequest,
    scopes: readonly string[],
  ): Promise<ResolvedPerson | undefined> {
    const { grants, signInIssuer = () => undefined } = this.options;
    if (!grants.resolvePerson) return undefined;
    const named = tenant ?? claims.tenant;
    const question = { entry, claims, asserted, tenant: named, clientId, scopes };
    try {
      const answer = await askForPerson(grants.resolvePerson, question, {
        // A tenant named already is only confirmed; else the entry's own tenants limit the answer
        tenants: named === undefined ? assertionGrantTenantsOf(entry) : [named],
        signInIssuer,
      });
      if (answer === undefined && isSharedAudTenant(entry, tenant)) {
        throw new PersonResolverError(
          'auth.assertionGrants.resolvePerson answered nobody where several aud_tenant values stand for one tenant',
        );
      }
      if (answer !== 'no account') return answer;
    } catch (error) {
      if (!(error instanceof PersonResolverError)) throw error;
      throw new IdJagError('person_not_resolved', { cause: error });
    }
    this.deps.logger.info('Identity assertion refused at token endpoint: resolvePerson knows no account', {
      issuer: entry.issuer,
      client: wagLogValue(clientId),
    });
    throw new TokenErrorAnswer(NO_ACCESS);
  }

  /**
   * The claims of the token but its times, refused when they name a reserved subject or a tenant the entry's people may
   * not have.
   */
  private tokenClaimsOf(
    { entry, key: entryKey, claims, tenant, asserted }: IdJagVerification,
    request: IdJagRedemptionRequest,
    scopes: readonly string[],
    person: ResolvedPerson | undefined,
  ): Record<string, unknown> {
    const subject = person ? person.sub : this.verifier.subjectOf(entry, claims.sub);
    // A token whose subject is its client speaks for the client itself (RFC 9068 §2.2), never for a person
    const namesClient = subject === request.clientId;
    if (subject === undefined || namesClient || isAnonymousSubject(subject) || this.deps.isReservedSubject(subject)) {
      throw new IdJagError('reserved_subject');
    }
    const { ownIssuer, tenant: tenantResolver } = this.options;
    // The one of its `tenants` the provider names is written where `auth.tenant` reads it, like one the entry chose
    const chosenTenant = person?.tenant ?? tenant ?? (tenantResolver === undefined ? undefined : claims.tenant);
    const tokenClaims = {
      ...idJagAccessTokenClaims({
        entry,
        entryKey,
        person: person
          ? hostsPerson(entry, person, ownIssuer?.(), claims, asserted.signIn)
          : providersPerson(entry, subject, claims, asserted.signIn),
        ...(asserted.actor && { actor: asserted.actor }),
        clientId: request.clientId,
        scopes,
        ...(chosenTenant !== undefined && { tenant: { claim: this.tenantClaim(), value: chosenTenant } }),
        ...(this.options.incrementalAuth && { authorizedApps: entry.apps ?? [] }),
        ...(request.dpopJkt !== undefined && { dpopJkt: request.dpopJkt }),
        issuingServer: this.deps.issuingServer,
      }),
      iss: request.issuer,
      aud: request.audience,
      jti: randomUUID(),
    };
    this.refuseOtherTenant(entry, tokenClaims, chosenTenant, person);
    return tokenClaims;
  }

  /** Where the token carries its tenant. */
  private tenantClaim(): string {
    const { grants, tenant, claimsMapping } = this.options;
    const claim = wagTenantClaimFor(grants, tenant) ?? 'tenant';
    // Startup refuses such a claim for an entry with a tenant, but cannot know of a tenant the host names
    const otherMeaning = otherMeaningOf(claim, claimsMapping);
    if (otherMeaning === undefined) return claim;
    throw wrongTenant(`no tenant can be in '${claim}', ${otherMeaning}`);
  }

  /**
   * What `auth.tenant` reads from the token must be the tenant the entry, the ID-JAG or the host named, or one of the
   * entry's `tenants`. A token without a tenant is not issued where the server would refuse it at each request
   * (`auth.tenantRequired`), nor one whose user may not be in its tenant there (`auth.issuerTenants`).
   */
  private refuseOtherTenant(
    entry: IdJagGrantEntry,
    tokenClaims: Record<string, unknown>,
    chosen: string | undefined,
    person: ResolvedPerson | undefined,
  ): void {
    const { tenant: resolver, tenantRequired, mayNameTenant } = this.options;
    const ownIssuer = this.options.ownIssuer?.();
    let tenant = chosen;
    if (chosen === undefined) {
      // The email of a user the host named may be the one it was asked with, so it names a tenant like the provider's
      const provider = person ? undefined : ownIssuer;
      const read = idJagTokenTenantOf(entry, tokenClaims, { tenant: resolver, tenantRequired, ownIssuer: provider });
      if (read.unlistedTenant !== undefined) {
        const unlisted = wagLogValue(read.unlistedTenant);
        if (!person) throw wrongTenant(`${UNLISTED_TENANT_MESSAGE} (${unlisted})`);
        const missing = assertionGrantTenantsOf(entry)
          ? "is none of the entry's tenants"
          : 'needs an entry that lists its tenants, or a tenant that resolvePerson answers itself';
        throw wrongTenant(`the tenant auth.tenant reads from the user resolvePerson named (${unlisted}) ${missing}`);
      }
      if (!read.accepted) throw wrongTenant('no tenant is named, and auth.tenantRequired asks for one');
      tenant = read.tenant;
    } else if (resolver === undefined || resolveTenant(tokenClaims, resolver) !== chosen) {
      throw wrongTenant('auth.tenant reads another tenant from the token than the one named for it, or none');
    }
    const issuer = person?.issuer === ownIssuer ? undefined : person?.issuer;
    if (issuer === undefined || tenant === undefined || mayNameTenant?.(issuer, tenant, entry) === true) return;
    throw wrongTenant(`auth.issuerTenants does not list ${wagLogValue(tenant)} for the issuer resolvePerson answered`);
  }

  /** Time passes after the signature is checked, while the client's document is fetched and the use is recorded. */
  private refuseExpired({ exp = 0 }: IdJagClaims): void {
    if (exp + ID_JAG_CLOCK_TOLERANCE_SECONDS <= this.now() / 1000) throw new IdJagError('expired');
  }

  /**
   * Record that the ID-JAG was used, or refuse it: used before, or not recordable now. The record outlives the ID-JAG
   * by the clock tolerance of an instance whose clock is behind.
   */
  private async recordUse(entry: IdJagGrantEntry, claims: IdJagClaims): Promise<void> {
    const key = `${REPLAY_KEY_PREFIX}${sha256Base64url(JSON.stringify([entry.issuer, claims.jti]))}`;
    let isFirstUse: boolean;
    try {
      const ttlSeconds = wagReplayTtlSeconds(claims.exp ?? 0, this.now() / 1000, ID_JAG_CLOCK_TOLERANCE_SECONDS);
      isFirstUse = await claimWagKey(await this.deps.store(), key, ttlSeconds);
    } catch (error) {
      throw new IdJagError('use_not_recorded', { cause: error });
    }
    if (!isFirstUse) throw new IdJagError('already_used');
  }

  /** Sign the token. Its lifetime starts here, not when the record of the ID-JAG's use was asked for. */
  private async issue(
    entry: IdJagGrantEntry,
    tokenClaims: Record<string, unknown>,
    scopes: readonly string[],
    { audience, dpopJkt }: IdJagRedemptionRequest,
  ): Promise<IdJagTokenResponse> {
    const issuedAt = Math.floor(this.now() / 1000);
    const ttlSeconds = ttlSecondsOf(entry);
    const accessToken = await this.deps.sign({ ...tokenClaims, iat: issuedAt, exp: issuedAt + ttlSeconds });
    this.deps.logger.info('Token issued for an identity assertion', {
      issuer: entry.issuer,
      client: wagLogValue(tokenClaims['client_id']),
    });
    return {
      access_token: accessToken,
      token_type: dpopJkt === undefined ? 'Bearer' : 'DPoP',
      expires_in: ttlSeconds,
      ...(scopes.length > 0 && { scope: scopes.join(' ') }),
      resource: audience,
    };
  }

  /**
   * One line per refusal: the reason and the client, never the assertion, its subject or its email. Of an error the
   * host's own callback threw, only the kind is written, since its text may name the person.
   */
  private logRefusal(error: IdJagError, { clientId }: IdJagRedemptionRequest): void {
    const { cause } = error;
    const thrownByHost = cause instanceof Error && cause.cause instanceof Error ? cause.cause.name : undefined;
    const fields = {
      client: wagLogValue(clientId),
      ...(cause instanceof Error && { cause: wagLogValue(cause.message) }),
      ...(thrownByHost !== undefined && { error: wagLogValue(thrownByHost) }),
    };
    const line = `Identity assertion refused at token endpoint: ${error.reason}`;
    if (OWN_FAILURES.includes(error.reason)) {
      this.deps.logger.error(line, fields);
    } else {
      this.deps.logger.warn(line, fields);
    }
  }
}

function wrongTenant(why: string): IdJagError {
  return new IdJagError('wrong_tenant', { cause: new Error(why) });
}

function ttlSecondsOf(entry: IdJagGrantEntry): number {
  return entry.accessTokenTtlSeconds ?? ID_JAG_MAX_ACCESS_TOKEN_TTL_SECONDS;
}

/** Whether the request proved the key an ID-JAG is bound to (`cnf.jkt`). */
function provesKeyOf(claims: JWTPayload, dpopJkt: string | undefined): boolean {
  const confirmation: unknown = claims['cnf'];
  if (dpopJkt === undefined || typeof confirmation !== 'object' || confirmation === null) return false;
  return (confirmation as Record<string, unknown>)['jkt'] === dpopJkt;
}
