import type { JSONWebKeySet } from '../common/jwt.types';
import type { WagRegistryOptions } from './wag/wag.registry.types';
import type { WagGrantEntry } from './wag/wag.types';

/** Where an entry's signing keys are: inline, or at a URL. */
export interface AssertionGrantKeySource {
  /** Its public keys inline. */
  jwks?: JSONWebKeySet;
  /** Where its public keys are, when not inline: an https URL, or http on a loopback host; anything else fails startup. */
  jwksUri?: string;
}

/**
 * An enterprise identity provider whose ID-JAGs (SEP-990) the token endpoint redeems. It writes every claim of them, so
 * each holds for its own people only: `sub`, `email`, `name`, `scope`, how it signed them in (`acr`, `amr`, `auth_time`)
 * and who acts for them (`act`) go into the token, each of a set type and size. Rules find the provider beside them in
 * `claims.id_jag.iss`.
 */
export interface IdJagGrantEntry extends AssertionGrantKeySource {
  profile: 'id-jag';
  /** Names the entry in logs and caches: `[a-z0-9-]{1,64}`, unique across entries. */
  id?: string;
  /** The identity provider's issuer identifier, exactly as its ID-JAGs' `iss`. */
  issuer: string;
  /** Put before the ID-JAG's `sub` in the token's `sub`; needed on all but one of several `id-jag` entries. */
  subjectPrefix?: string;
  /**
   * Whose users its ID-JAGs name. `'provider'`: the provider's, kept apart from a user of this server with the same
   * subject. `'server'`: this server's own, when the same person has the same subject at both.
   * @default 'provider'
   */
  subjects?: 'provider' | 'server';
  /**
   * Find the provider's keys through its metadata (OpenID Connect Discovery, then RFC 8414), read again within the hour.
   * Not with `jwks` or `jwksUri`.
   */
  discovery?: boolean;
  /**
   * The tenant of every person this entry names. An ID-JAG that names another one, in `aud_tenant` or `tenant`, is
   * refused. Set one of `tenant`, `audTenants` and `tenants`, which need `auth.tenant` to read the tenant of a caller;
   * with none, the entry's people have no tenant.
   */
  tenant?: string;
  /**
   * The tenant for each `aud_tenant` value an ID-JAG may carry; one with no value, or another, is refused. Two values
   * with one tenant need `resolvePerson`: the provider may give one subject to a person in each.
   */
  audTenants?: Record<string, string>;
  /**
   * The tenants its ID-JAGs may name themselves: in `tenant`, or in a claim the token keeps (`email`, `name`, `sub`)
   * that a function `auth.tenant` reads. A subject is unique only within a tenant, so such a function must answer a
   * tenant of its own for each tenant of the provider. Unset, they may name none; the provider of remote mode may then
   * name any in such a claim.
   */
  tenants?: string[];
  /**
   * For people your server knows by the NameID of a SAML sign-in at this provider: the entity ID of the SAML issuer. Each
   * ID-JAG must then name its person in `sub_id` too, as a `saml-nameid` of exactly this issuer, and `resolvePerson`,
   * which is needed, is given it as `samlSubject`. The provider writes it, as everything in an ID-JAG. Unset, a `sub_id`
   * is ignored. Like a tenant, a SAML issuer belongs to one organization.
   */
  samlIssuer?: string;
  /**
   * The customer this provider belongs to, in your own words. A tenant belongs to one organization: two `id-jag`
   * entries that name the same tenant fail startup unless both have the same `organization`.
   */
  organization?: string;
  /** The provider checks its users' emails, which counts where it sends no `email_verified`. @default false */
  verifiesEmail?: boolean;
  /** The apps its people's tokens reach when incremental authorization is on (default none). */
  apps?: string[];
  /** Access token lifetime (default 3600, max 3600). */
  accessTokenTtlSeconds?: number;
  /** The longest an accepted ID-JAG may live, `exp - iat` (default 600, max 3600). */
  maxAssertionLifetimeSeconds?: number;
  /**
   * Accept a client that does not authenticate (a public client, known by its `client_id` alone), so whoever holds an
   * unused ID-JAG can redeem it. Without it, such a client needs an ID-JAG bound to a key it proves with DPoP, and is
   * told the same for an issuer that has an entry and one that has none; with it, anyone can tell that this one has.
   * @default false
   */
  allowPublicClients?: boolean;
}

/** One trusted issuer of JWT authorization grants under one profile, discriminated by `profile`. */
export type AssertionGrantEntry = IdJagGrantEntry | WagGrantEntry;

/** The suffix of a grant profile URN that an entry names: `id-jag` or `wag`. */
export type AssertionGrantProfile = AssertionGrantEntry['profile'];

/**
 * The limits on jwt-bearer token requests.
 * @experimental
 */
export interface AssertionGrantsRateLimit {
  /**
   * Requests per client IP, for each workload grant, and for each ID-JAG on a server with `resolveIssuer`; unset, 600
   * per minute on a server with a `wag` entry or `resolveIssuer`. `false` turns it off. A hosted platform's agents can
   * share egress IPs, so raise it or turn it off for such a platform and rely on the per-entry `rateLimit`.
   */
  perIp?: false | { maxRequests: number; windowMs?: number };
}

/** `auth.assertionGrants`: the issuers whose JWT authorization grants the token endpoint redeems (RFC 7523). */
export interface AssertionGrantsOptions {
  /** One entry per issuer and profile; may be empty when `registry` or `resolveIssuer` is set. */
  issuers: AssertionGrantEntry[];
  /**
   * Find the `id-jag` entry of an issuer that is not in `issuers`, such as a customer kept in your database. It is asked
   * with the `iss` of an ID-JAG nobody vouched for yet: an https URL of at most 512 characters, before any key is
   * fetched. The answer is checked like a configured entry, and what {@link IdJagResolvedEntry} says. An entry is kept
   * for 60 seconds, so a removed one ends within that time with its tokens; an unknown issuer is asked for again after 10
   * seconds. An error refuses, and so does an entry that cannot be used, which the log names once; neither says that the
   * issuer is gone.
   */
  resolveIssuer?: (issuer: string) => IdJagEntryAnswer | Promise<IdJagEntryAnswer>;
  /**
   * Say whose user the person of an ID-JAG is, once every check of it passed. Without this, or when it answers
   * undefined, the entry says so with its `subjects`: a user of the provider, apart from this server's users, unless it
   * is `'server'`. The user it names is the same caller everywhere as when they sign in here, so answer one only from a
   * link your server stored for the `issuer`, `tenant` and `subject`, never because an email matches. An error or an
   * answer of another form refuses, and so does undefined where several `audTenants` values stand for one tenant. It may be asked more than once for one ID-JAG, and its answer stays in the token until that
   * expires.
   */
  resolvePerson?: (person: AssertedPerson) => AssertedPersonAnswer | Promise<AssertedPersonAnswer>;
  /**
   * Keep `wag` entries in the token storage and write them at runtime through the `WagRegistry` service; its presence
   * enables WAG. Needs `JWT_SECRET` and a token storage with compare-and-set (Redis, Upstash, SQLite, D1 or Durable
   * Objects).
   * @experimental
   */
  registry?: WagRegistryOptions;
  /**
   * Accept a token storage that records a used assertion (`jti`) in this instance only (no conditional write, or memory
   * in a distributed or serverless deployment), so each instance accepts it once; logs one warning (default false: such
   * a storage fails startup). For `wag` entries, `maxAgents` then counts agents in the shared token storage without a
   * lock (per instance when there is none), and static entry ids are recorded without a lock and read back.
   */
  allowPerInstanceReplay?: boolean;
  /** The claim a token carries the tenant of its entry in, needed when `auth.tenant` is a function. */
  tenantClaim?: string;
  /**
   * A static documentation URL added as `error_uri` to the refusals an administrator of this server must act on.
   * @experimental
   */
  errorUri?: string;
  /**
   * Answer every refused WAG with one body; the reason goes to the server log only (default false).
   * @experimental
   */
  genericErrors?: boolean;
  /**
   * Limits on jwt-bearer token requests.
   * @experimental
   */
  rateLimit?: AssertionGrantsRateLimit;
}

/** The fields of an entry of any profile that the checks across entries, the lookup and the caches read. */
export interface AssertionGrantEntryFields extends AssertionGrantKeySource {
  profile: string;
  id?: string;
  issuer: string;
  /** A stored entry's revision; a configured entry has none. */
  version?: number;
  /** Find the keys through the issuer's metadata. */
  discovery?: boolean;
  subjectPrefix?: string;
  tenants?: readonly string[];
  /** The one tenant an entry gives every token it issues. */
  tenant?: string;
  /** The tenants an entry maps `aud_tenant` values to. */
  audTenants?: Readonly<Record<string, string>>;
  /** The customer an `id-jag` entry's provider belongs to. */
  organization?: string;
  /** The SAML issuer whose people an `id-jag` entry's provider names. */
  samlIssuer?: string;
  /** The claim that tells apart the entries of one profile on one issuer. */
  match?: unknown;
}

/**
 * An entry `assertionGrants.resolveIssuer` answers. Its people are the provider's, and `subjectPrefix` tells them from
 * those of every other entry. With a tenant or a `samlIssuer` it names the `organization` that they belong to.
 */
export type IdJagResolvedEntry = IdJagGrantEntry & { subjects?: 'provider'; subjectPrefix: string } & (
    | { organization: string }
    | { tenant?: undefined; audTenants?: undefined; tenants?: undefined; samlIssuer?: undefined }
  );

/** What `assertionGrants.resolveIssuer` answers: the issuer's entry, or nothing for an issuer it does not know. */
export type IdJagEntryAnswer = IdJagResolvedEntry | null | undefined;

/**
 * The NameID a person has at a SAML sign-in, with all that qualifies it: `nameId` alone names nobody (SAML 2.0 core
 * §2.2.2, and §3.2.2 of the ID-JAG draft). Compare every member your own SAML sign-in stores.
 */
export interface SamlSubject {
  /** The entity ID of the SAML issuer: the entry's `samlIssuer`. */
  readonly issuer: string;
  readonly nameId: string;
  /** The `Format` of the NameID. */
  readonly nameIdFormat?: string;
  /** The `NameQualifier` of the NameID. */
  readonly nameQualifier?: string;
  /** The `SPNameQualifier` of the NameID: the service provider that the name is for. */
  readonly spNameQualifier?: string;
  /** The `SPProvidedID` of the NameID. */
  readonly spProvidedId?: string;
}

/**
 * The person of a verified ID-JAG, as `assertionGrants.resolvePerson` is asked about them. The identity provider of the
 * entry says all of it, so it holds for people of that provider only.
 */
export interface AssertedPerson {
  /** The identity provider that named them: the entry's `issuer`. */
  readonly issuer: string;
  /**
   * Their subject at that provider, without the entry's `subjectPrefix`. It names them only together with `issuer` and
   * `tenant`, and with `audTenant` where several of its values stand for one tenant.
   */
  readonly subject: string;
  /** The entry's `id` and `organization`, when it has them. */
  readonly entryId?: string;
  readonly organization?: string;
  readonly email?: string;
  /** Whether the provider said that the email is theirs (`email_verified: true`), or its entry does (`verifiesEmail`). */
  readonly emailVerified: boolean;
  readonly name?: string;
  /** The tenant the entry or the ID-JAG puts them in. */
  readonly tenant?: string;
  /** The ID-JAG's `aud_tenant`, as the provider names the tenant: one the entry maps, or its own `tenant`. */
  readonly audTenant?: string;
  /**
   * Your own identifier of the person, as the provider has it (`aud_sub`). It may write anybody's: use it only to look
   * among the people of this provider or `organization`, never as the answer's `sub` by itself.
   */
  readonly audSub?: string;
  /** The person as the provider names them at a SAML sign-in, for an entry with `samlIssuer`. */
  readonly samlSubject?: SamlSubject;
  /** The client that redeems the ID-JAG. */
  readonly clientId: string;
  /** The scopes the token gets, unless the answer names fewer. */
  readonly scopes: readonly string[];
}

/** A user of this server, as they sign in without an ID-JAG. */
export interface ResolvedPerson {
  /** Their `sub` when they sign in here. */
  sub: string;
  /**
   * For a user who signs in through `auth.providers`, one provider or several: the issuer that names them at sign-in,
   * which is the provider's `issuer` (its token endpoint when it has none) or one of its `additionalIssuers`. Without
   * it, `sub` is a user your own login names, or in remote mode one of the provider.
   */
  issuer?: string;
  /**
   * Their tenant. One the entry or the ID-JAG names already can only be confirmed, and an entry with `tenants` allows
   * only those. An entry without them lets `auth.tenant` read no other claim of this user, such as `email`, so answer
   * the tenant here then.
   */
  tenant?: string;
  /** The scopes they may have; the token gets those of its scopes that are listed. */
  scopes?: string[];
  /** The email of your own user record, never the one you were asked with: rules may tell your users apart by it. */
  email?: string;
  name?: string;
  /**
   * Whether the token says how the provider signed them in (`acr`, `amr`, `auth_time`), so that a rule which asks for
   * `mfa` takes this provider's word for your user. Unset, it says nothing of it and such a rule refuses.
   * @default false
   */
  keepSignIn?: boolean;
}

/** `false`: this server has no account for them, the client gets `access_denied`. Undefined: as without the callback. */
export type AssertedPersonAnswer = ResolvedPerson | false | undefined;
