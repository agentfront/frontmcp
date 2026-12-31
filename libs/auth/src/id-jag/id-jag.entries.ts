// The `id-jag` entries of a server: the configured ones, and those `assertionGrants.resolveIssuer` answers.
import type { JWTVerifyGetKey } from 'jose';

import { SharedRuns } from '@frontmcp/utils';

import {
  assertionGrantIdConflict,
  assertionGrantKeySource,
  assertionGrantSamlConflict,
  assertionGrantsConfigProblem,
  assertionGrantTenantConflict,
} from '../assertion-grants/assertion-grants.config';
import { assertionGrantTenantsOf } from '../assertion-grants/assertion-grants.tenants';
import { idJagEntryOf, isIdJagToken, type IdJagEntryRef } from '../assertion-grants/assertion-grants.tokens';
import type { IdJagGrantEntry } from '../assertion-grants/assertion-grants.types';
import { wagIssuerProblem } from '../assertion-grants/wag/wag.config';
import { WAG_SIGNING_ALGORITHMS } from '../assertion-grants/wag/wag.constants';
import { WagKeySource, type WagKeySourceDeps } from '../assertion-grants/wag/wag.keys';
import { wagLogValue } from '../assertion-grants/wag/wag.redemption';
import type { AuthLogger } from '../common/auth-logger.interface';
import { idJagGrantEntrySchema } from '../options/shared.schemas';
import type { IdJagEntries } from './id-jag';
import { AnsweredEntries } from './id-jag.answered';
import { idJagPersonProblem } from './id-jag.config';
import {
  ID_JAG_KNOWN_ISSUER_TTL_MS,
  ID_JAG_MAX_ISSUER_LENGTH,
  ID_JAG_RESOLVER_TIMEOUT_MS,
  ID_JAG_UNKNOWN_ISSUER_TTL_MS,
} from './id-jag.constants';
import { settledWithin } from './id-jag.resolvers';
import { isIdJagEntry, type IdJagEntryKeyOf } from './id-jag.token';

/** The most answers kept: entries the host gave, and issuers it does not know. A stranger adds to the second only. */
const MAX_KNOWN_ISSUERS = 5000;
const MAX_UNKNOWN_ISSUERS = 1000;
/** The most issuers asked for at once that only an ID-JAG nobody vouched for names; those of our own tokens always are. */
const MAX_CONCURRENT_STRANGERS = 20;
/** How long such a question counts as asked at most, when the host's callback never ends. */
const MAX_STRANGER_MS = 60_000;

const UNUSABLE_ANSWER = 'auth.assertionGrants.resolveIssuer answered an entry that cannot be used';

/** An entry as the verifier uses it. */
export interface FoundIdJagEntry {
  entry: IdJagGrantEntry;
  /** What tokens issued under it name it by (`idJagEntryKeys`). */
  key: string;
  /** Its place among the configured entries. */
  position?: number;
  /** The keys of an answered entry; whatever URL the host stored, only public addresses are asked for them. */
  keys?: JWTVerifyGetKey;
}

interface AnsweredEntry extends FoundIdJagEntry {
  keys: JWTVerifyGetKey;
  keySource: string;
  until: number;
}

/** What is known of an issuer: its entry, or none; `problem` says why what the host answered for it cannot be used. */
interface KnownIssuer {
  found?: FoundIdJagEntry;
  problem?: string;
}

/**
 * Whether the entry a token was issued under is still the issuer's as it was. `'unchecked'`: the host could not say, or
 * answered an entry that cannot be used.
 */
export type IdJagTokenState = 'live' | 'ended' | 'unchecked';

/** What the check of a token found, with the entry its issuer has now: it says which tenants the token may name. */
export interface IdJagTokenCheck {
  state: IdJagTokenState;
  entry?: IdJagGrantEntry;
}

/** Whether a stored owner may stay, with the entry their issuer has now: it says which tenants it may name. */
export interface IdJagOwnerCheck {
  mayStay: boolean;
  entry?: IdJagGrantEntry;
}

/** The pieces the entries use besides the options. */
export interface IdJagIssuersDeps extends WagKeySourceDeps {
  logger?: AuthLogger;
  /** Why the server could not read back the tenant an entry puts in its tokens (`idJagTenantSetupProblem`). */
  tenantSetupProblem?: (entry: IdJagGrantEntry) => string | undefined;
}

/**
 * Thrown when `resolveIssuer` failed, took too long or answered an entry that cannot be used, or when too many new
 * issuers are asked for at once.
 */
export class IdJagIssuerLookupError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'IdJagIssuerLookupError';
  }
}

/**
 * Finds the `id-jag` entry of an issuer, for an ID-JAG and for each request with a token issued for one. A configured
 * entry is found without any I/O and always wins. For another issuer the host's `resolveIssuer` is asked, once for all
 * that wait; its answer is checked like a configured entry and kept for a minute, an unknown issuer for ten seconds.
 */
export class IdJagIssuers {
  /** By issuer; undefined for an issuer with two entries, of which none is picked. */
  private readonly configured: ReadonlyMap<string, FoundIdJagEntry | undefined>;
  private readonly answered = new AnsweredEntries<AnsweredEntry>(MAX_KNOWN_ISSUERS);
  private readonly unfound = new Map<string, { until: number; problem?: string }>();
  private readonly lookups = new SharedRuns<KnownIssuer>({ inRequest: true });
  /** The questions of strangers the host still works on, each with when it stops to count. */
  private readonly strangers = new Set<{ until: number }>();

  constructor(
    private readonly options: IdJagEntries,
    /** Names the state of an entry in its tokens (`idJagEntryKeys`). */
    private readonly entryKey: IdJagEntryKeyOf,
    private readonly deps: IdJagIssuersDeps = {},
  ) {
    const configured = new Map<string, FoundIdJagEntry | undefined>();
    for (const [position, entry] of options.issuers.entries()) {
      if (!isIdJagEntry(entry)) continue;
      const found = { entry, position, key: entryKey(entry) };
      configured.set(entry.issuer, configured.has(entry.issuer) ? undefined : found);
    }
    this.configured = configured;
  }

  /** The configured entry of an issuer, without asking anyone. */
  configuredEntry(issuer: string): FoundIdJagEntry | undefined {
    return this.configured.get(issuer);
  }

  /** The configured entries and the answered ones kept now. */
  get entries(): IdJagGrantEntry[] {
    return [...this.configured.values(), ...this.answered.values()].flatMap((found) => found?.entry ?? []);
  }

  /**
   * The entry of the issuer an ID-JAG names that nobody vouched for yet.
   * @throws IdJagIssuerLookupError when the host could not say; nothing is known of the issuer then
   */
  async find(issuer: string): Promise<FoundIdJagEntry | undefined> {
    return (await this.knownOf(issuer, 'stranger')).found;
  }

  private async knownOf(issuer: string, asker: 'stranger' | 'own token'): Promise<KnownIssuer> {
    if (this.configured.has(issuer) || !this.options.resolveIssuer) return { found: this.configured.get(issuer) };
    // What a stranger wrote reaches the host only as the https URL of an issuer, in its one normalized form
    if (issuer.length > ID_JAG_MAX_ISSUER_LENGTH || wagIssuerProblem(issuer, false, { production: true })) return {};
    const answered = this.answered.get(issuer);
    if (answered && this.now() < answered.until) return { found: answered };
    const unfound = this.unfound.get(issuer);
    if (unfound && this.now() < unfound.until) return unfound;
    return this.lookUp(issuer, answered, asker === 'stranger' && answered === undefined);
  }

  /** The answered entry of an issuer kept now, for a check that cannot wait: the request asked for it before. */
  keptEntry(issuer: string): IdJagGrantEntry | undefined {
    return this.answered.get(issuer)?.entry;
  }

  /**
   * Whether the entry a token was issued under is still the issuer's as it was. A token that names none has ended.
   * @throws IdJagIssuerLookupError when `resolveIssuer` failed
   */
  async check(tokenClaims: Readonly<Record<string, unknown>>): Promise<IdJagTokenCheck> {
    const named = idJagEntryOf(tokenClaims);
    if (named === undefined) return { state: 'ended' };
    const { found, problem } = await this.knownOf(named.issuer, 'own token');
    if (problem !== undefined) return { state: 'unchecked' };
    return { state: found?.key === named.entry ? 'live' : 'ended', entry: found?.entry };
  }

  /**
   * The entry the issuer of a token of ours has now, whatever changed in it; undefined for one that has none.
   * @throws IdJagIssuerLookupError when the host could not say: an answer that cannot be used does not say it is gone
   */
  async entryOf(issuer: string): Promise<IdJagGrantEntry | undefined> {
    const { found, problem } = await this.knownOf(issuer, 'own token');
    if (problem !== undefined) throw new IdJagIssuerLookupError(`${UNUSABLE_ANSWER}: ${problem}`);
    return found?.entry;
  }

  /**
   * Whether a stored owner may still stand for a person an ID-JAG named: only while the issuer their token was issued
   * under has an entry, which is answered too. A changed entry ends the token, and leaves the work its people started.
   * An owner that a release candidate stored names no entry, so nothing says that it still has one.
   * @throws IdJagIssuerLookupError when `resolveIssuer` could not say, or answered an entry that cannot be used
   */
  async checkOwner(owner: {
    claims: Readonly<Record<string, unknown>>;
    idJagEntry?: IdJagEntryRef;
  }): Promise<IdJagOwnerCheck> {
    if (owner.idJagEntry === undefined) return { mayStay: !isIdJagToken(owner.claims) };
    const entry = await this.entryOf(owner.idJagEntry.issuer);
    return { mayStay: entry !== undefined, entry };
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Ask the host once for every request that waits for the same issuer. */
  private lookUp(issuer: string, previous: AnsweredEntry | undefined, isLimited: boolean): Promise<KnownIssuer> {
    if (!this.lookups.has(issuer) && isLimited && this.waitingStrangers() >= MAX_CONCURRENT_STRANGERS) {
      return Promise.reject(new IdJagIssuerLookupError('too many unknown issuers are asked for at once'));
    }
    return this.lookups.join(issuer, async () => {
      const stranger = { until: this.now() + MAX_STRANGER_MS };
      if (isLimited) this.strangers.add(stranger);
      const calls: Promise<unknown>[] = [];
      try {
        return await this.ask(issuer, previous, calls);
      } finally {
        // Nobody waits for a call that took too long, but the host may still work on it
        void Promise.allSettled(calls).then(() => this.strangers.delete(stranger));
      }
    });
  }

  private waitingStrangers(): number {
    const now = this.now();
    for (const stranger of this.strangers) if (now >= stranger.until) this.strangers.delete(stranger);
    return this.strangers.size;
  }

  private async ask(
    issuer: string,
    previous: AnsweredEntry | undefined,
    calls: Promise<unknown>[],
  ): Promise<KnownIssuer> {
    const asked = this.now();
    const answer = await this.askHost(issuer, calls);
    if (answer === undefined) return this.keepUnfound(issuer);
    const parsed = idJagGrantEntrySchema.safeParse(answer);
    if (!parsed.success) return this.keepUnfound(issuer, parsed.error.issues[0]?.message ?? 'it is no entry');
    const entry = parsed.data;
    const problem = this.problemOf(issuer, entry);
    if (problem !== undefined) return this.keepUnfound(issuer, problem);
    await this.forgetReplaced(entry, calls);
    // Nothing waits from here to `keep`, so two entries answered at once see each other
    const conflict = this.conflictOf(entry);
    if (conflict !== undefined) return this.keepUnfound(issuer, conflict);
    const keySource = assertionGrantKeySource(entry);
    const keys = previous?.keySource === keySource ? previous.keys : this.keysOf(entry);
    // The minute counts from the question: other entries were asked for since, and the host may have removed this one
    const until = asked + ID_JAG_KNOWN_ISSUER_TTL_MS;
    const found = { entry, key: this.entryKey(entry), keys, keySource, until };
    this.unfound.delete(issuer);
    this.answered.keep(found);
    return { found };
  }

  /**
   * Keep that an issuer has no entry, or why its answer cannot be used, which is logged when it is not kept already.
   * Such an answer does not say that the entry is gone, so what it had before stays taken: its prefix and its tenants.
   */
  private keepUnfound(issuer: string, problem?: string): KnownIssuer {
    if (problem !== undefined && this.unfound.get(issuer)?.problem !== problem) {
      this.deps.logger?.warn(UNUSABLE_ANSWER, { issuer: wagLogValue(issuer), problem });
    }
    if (problem === undefined) this.answered.delete(issuer);
    this.unfound.delete(issuer);
    this.unfound.set(issuer, { until: this.now() + ID_JAG_UNKNOWN_ISSUER_TTL_MS, problem });
    const [oldest] = this.unfound.keys();
    if (this.unfound.size > MAX_UNKNOWN_ISSUERS) this.unfound.delete(oldest);
    return { problem };
  }

  /** What the host answers for an issuer; undefined for none, which a database often says with null. */
  private async askHost(issuer: string, calls: Promise<unknown>[]): Promise<unknown> {
    try {
      const call = (async () => this.options.resolveIssuer?.(issuer))();
      calls.push(call);
      return (await settledWithin(ID_JAG_RESOLVER_TIMEOUT_MS, () => call)) ?? undefined;
    } catch (error) {
      throw new IdJagIssuerLookupError('auth.assertionGrants.resolveIssuer failed', { cause: error });
    }
  }

  private problemOf(issuer: string, entry: IdJagGrantEntry): string | undefined {
    if (entry.issuer !== issuer) return 'it is the entry of another issuer';
    if (entry.subjects === 'server') {
      return "subjects: 'server' is for configured entries; name a user of this server with resolvePerson";
    }
    if (!entry.subjectPrefix) return 'it needs a subjectPrefix, since another issuer may name the same subject';
    if (entry.organization === undefined && assertionGrantTenantsOf(entry) !== undefined) {
      return 'it names a tenant, so it needs the organization that tenant belongs to';
    }
    if (entry.organization === undefined && entry.samlIssuer !== undefined) {
      return 'it has a samlIssuer, so it needs the organization that SAML issuer belongs to';
    }
    const personProblem = this.options.resolvePerson ? undefined : idJagPersonProblem(entry);
    if (personProblem !== undefined) return personProblem;
    return assertionGrantsConfigProblem([...this.options.issuers, entry]) ?? this.deps.tenantSetupProblem?.(entry);
  }

  private conflictOf(entry: IdJagGrantEntry): string | undefined {
    for (const other of this.answered.near(entry)) {
      const conflict = conflictBetween(entry, other.entry);
      if (conflict !== undefined) return conflict;
    }
    return undefined;
  }

  /**
   * Forget the entries that are in the way of `entry` but that the host replaced since: nobody asked for them again, so
   * only the host can say. A customer who changes their provider keeps their prefix and tenant this way. An answer that
   * cannot be used says nothing, so the entry stays.
   */
  private async forgetReplaced(entry: IdJagGrantEntry, calls: Promise<unknown>[]): Promise<void> {
    for (const other of this.answered.near(entry)) {
      if (this.now() < other.until || conflictBetween(entry, other.entry) === undefined) continue;
      const { issuer } = other.entry;
      const answer = await this.askHost(issuer, calls);
      const current = idJagGrantEntrySchema.safeParse(answer);
      const isUsable = current.success && this.problemOf(issuer, current.data) === undefined;
      const isReplaced = answer === undefined || (isUsable && conflictBetween(entry, current.data) === undefined);
      if (isReplaced && this.answered.get(issuer) === other) this.answered.delete(issuer);
    }
  }

  private keysOf({ issuer, jwks, jwksUri, discovery }: IdJagGrantEntry): JWTVerifyGetKey {
    const source = { issuer, jwks, jwksUri, discovery, algorithms: [...WAG_SIGNING_ALGORITHMS] };
    return new WagKeySource(source, { production: true }, this.deps).getKey;
  }
}

/** Why the people of two answered entries could not be told apart, or would share a tenant by mistake; or undefined. */
function conflictBetween(entry: IdJagGrantEntry, other: IdJagGrantEntry): string | undefined {
  if (other.issuer === entry.issuer) return undefined;
  const [prefix, taken] = [entry.subjectPrefix ?? '', other.subjectPrefix ?? ''];
  if (taken.startsWith(prefix) || prefix.startsWith(taken)) {
    return `subjectPrefix '${prefix}' and the '${taken}' of issuer '${other.issuer}' overlap`;
  }
  const both = [other, entry];
  return assertionGrantIdConflict(both) ?? assertionGrantTenantConflict(both) ?? assertionGrantSamlConflict(both);
}
