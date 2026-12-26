import type { AssertionGrantEntryFields } from '../assertion-grants/assertion-grants.types';
import { idJagEntryOf, isIdJagEntry, type IdJagEntryKeyOf } from './id-jag.token';

/** The configured `id-jag` entries, as the tokens issued under them are checked on each request: without any I/O. */
export class IdJagLiveEntries {
  private readonly keyByIssuer: ReadonlyMap<string, string>;

  constructor(issuers: readonly AssertionGrantEntryFields[], entryKey: IdJagEntryKeyOf) {
    this.keyByIssuer = new Map(issuers.filter(isIdJagEntry).map((entry) => [entry.issuer, entryKey(entry)]));
  }

  /** Whether the entry a token was issued under is still configured as it was; false for a token that names none. */
  isLive(tokenClaims: Readonly<Record<string, unknown>>): boolean {
    const named = idJagEntryOf(tokenClaims);
    return named !== undefined && this.keyByIssuer.get(named.issuer) === named.entry;
  }

  /** Whether an issuer still has an entry, whatever changed in it. */
  hasIssuer(issuer: string): boolean {
    return this.keyByIssuer.has(issuer);
  }
}
