// The entries `assertionGrants.resolveIssuer` answered, and which of them another one could be in the way of.
import { assertionGrantTenantsOf } from '../assertion-grants/assertion-grants.tenants';
import type { IdJagGrantEntry } from '../assertion-grants/assertion-grants.types';

/** An entry with what is kept beside it. */
interface Kept {
  entry: IdJagGrantEntry;
}

/**
 * The newest answered entries by issuer. Their prefixes, tenants and ids are indexed, so that one entry is compared with
 * the few it could overlap, not with those of every customer.
 */
export class AnsweredEntries<Found extends Kept> {
  private readonly byIssuer = new Map<string, Found>();
  /** Sorted by `subjectPrefix`. None starts with the prefix of another, since such an entry is never kept. */
  private readonly byPrefix: Found[] = [];
  private readonly byTenant = new Map<string, Set<Found>>();
  /** No two have one `id`, since such an entry is never kept. */
  private readonly byId = new Map<string, Found>();

  constructor(private readonly limit: number) {}

  get(issuer: string): Found | undefined {
    return this.byIssuer.get(issuer);
  }

  values(): Iterable<Found> {
    return this.byIssuer.values();
  }

  /** Keep the entry of an issuer as the newest, and forget the oldest over the limit. */
  keep(found: Found): void {
    const { entry } = found;
    this.delete(entry.issuer);
    this.byIssuer.set(entry.issuer, found);
    this.byPrefix.splice(this.placeOf(prefixOf(entry)), 0, found);
    for (const tenant of assertionGrantTenantsOf(entry) ?? []) {
      this.byTenant.set(tenant, (this.byTenant.get(tenant) ?? new Set()).add(found));
    }
    if (entry.id !== undefined) this.byId.set(entry.id, found);
    const [oldest] = this.byIssuer.keys();
    if (this.byIssuer.size > this.limit) this.delete(oldest);
  }

  delete(issuer: string): void {
    const found = this.byIssuer.get(issuer);
    if (!found) return;
    this.byIssuer.delete(issuer);
    if (found.entry.id !== undefined) this.byId.delete(found.entry.id);
    this.byPrefix.splice(this.placeOf(prefixOf(found.entry)), 1);
    for (const tenant of assertionGrantTenantsOf(found.entry) ?? []) {
      const sharing = this.byTenant.get(tenant);
      sharing?.delete(found);
      if (sharing?.size === 0) this.byTenant.delete(tenant);
    }
  }

  /**
   * The kept entries `entry` may overlap, the one of its own issuer included: those whose prefix starts with its own,
   * the one before them, which is the only one its prefix can start with, and those that name a tenant of it or have its
   * `id`.
   */
  near(entry: IdJagGrantEntry): Found[] {
    const prefix = prefixOf(entry);
    const place = this.placeOf(prefix);
    let end = place;
    while (end < this.byPrefix.length && prefixOf(this.byPrefix[end].entry).startsWith(prefix)) end++;
    const sharing = (assertionGrantTenantsOf(entry) ?? []).flatMap((tenant) => [...(this.byTenant.get(tenant) ?? [])]);
    const named = entry.id === undefined ? undefined : this.byId.get(entry.id);
    return [...new Set([...this.byPrefix.slice(Math.max(place - 1, 0), end), ...sharing, ...(named ? [named] : [])])];
  }

  /** Where the first prefix that is not before `prefix` is, or would be. */
  private placeOf(prefix: string): number {
    let [low, high] = [0, this.byPrefix.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (prefixOf(this.byPrefix[middle].entry) < prefix) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

function prefixOf({ subjectPrefix = '' }: IdJagGrantEntry): string {
  return subjectPrefix;
}
