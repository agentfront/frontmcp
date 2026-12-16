// The one entry an assertion reaches, and the key its caches use: per entry, never per issuer string.
import { assertionGrantKeySource } from './assertion-grants.config';
import type { AssertionGrantEntryFields } from './assertion-grants.types';

/** Whether an entry takes an assertion's claims beyond its `iss`: a profile's `match` rule, as data or code. */
export type AssertionGrantMatcher<Entry> = (entry: Entry, claims: Readonly<Record<string, unknown>>) => boolean;

/** The entry an assertion reaches and its position among all entries, or why none does. */
export type AssertionGrantLookup<Entry> =
  { entry: Entry; position: number } | { refusal: 'untrusted_issuer' | 'ambiguous_entry' };

/** Every entry of the profile on the issuer takes the assertion: the rule of a profile without `match`. */
function takesEvery(): boolean {
  return true;
}

/** Find the one entry of `profile` whose `issuer` is the assertion's `iss` and that `matches` its claims. */
export function findAssertionGrantEntry<Entry extends AssertionGrantEntryFields>(
  entries: readonly Entry[],
  profile: string,
  claims: Readonly<Record<string, unknown>>,
  matches: AssertionGrantMatcher<Entry> = takesEvery,
): AssertionGrantLookup<Entry> {
  const iss = claims['iss'];
  if (typeof iss !== 'string') return { refusal: 'untrusted_issuer' };
  const found: Array<{ entry: Entry; position: number }> = [];
  for (const [position, entry] of entries.entries()) {
    if (entry.profile === profile && entry.issuer === iss && matches(entry, claims)) found.push({ entry, position });
  }
  if (found.length > 1) return { refusal: 'ambiguous_entry' };
  return found[0] ?? { refusal: 'untrusted_issuer' };
}

/** The id an entry's caches use: its `id`, else one derived from its profile and position, which is never persisted. */
export function assertionGrantCacheId(entry: AssertionGrantEntryFields, position: number): string {
  return entry.id ?? `~${entry.profile}#${position}`;
}

/** The key an entry's key set and metadata are cached under: its cache id, version and key source. */
export function assertionGrantCacheKey(entry: AssertionGrantEntryFields, position: number): string {
  return JSON.stringify([assertionGrantCacheId(entry, position), entry.version ?? 0, assertionGrantKeySource(entry)]);
}
