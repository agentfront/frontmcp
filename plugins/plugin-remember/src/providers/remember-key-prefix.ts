import { createGlobMatcher, escapeGlob } from '@frontmcp/utils';

/**
 * Key prefixing for the stores that take a `keyPrefix` (Redis, Upstash).
 *
 * The Remember accessor hands a store keys that already start with the plugin's `keyPrefix`
 * (`remember:v2:user:…`), and the plugin gives the store the same prefix. Up to 1.9.1 the store
 * added it again, so entries lived under `remember:remember:v2:user:…` (#767). A key that already
 * carries the prefix is now stored as is, and the doubled key is where such an entry may still be.
 */

/** The longest glob the stores take (`assertValidPattern`): longer ones are refused, as a guard on pattern matching. */
export const MAX_GLOB_LENGTH = 500;

/** The longest start of `literal`, escaped, that leaves room for `reserve` more glob characters. */
export function escapedGlobHead(literal: string, reserve = 1): string {
  let head = '';
  for (const char of literal) {
    const next = head + escapeGlob(char);
    if (next.length + reserve > MAX_GLOB_LENGTH) break;
    head = next;
  }
  return head;
}

/** The backend key for a store key. */
export function prefixedStoreKey(keyPrefix: string, key: string): string {
  return keyPrefix && key.startsWith(keyPrefix) ? key : keyPrefix + key;
}

/** Where releases up to 1.9.1 stored a key that carries the prefix: with the prefix twice. */
export function doubledPrefixKey(keyPrefix: string, key: string): string | undefined {
  return keyPrefix && key.startsWith(keyPrefix) ? keyPrefix + key : undefined;
}

/** Whether a `keys()` glob already starts with the store's prefix, matched literally (escaped) or as given. */
function patternCarriesPrefix(keyPrefix: string, pattern: string): boolean {
  return keyPrefix !== '' && (pattern.startsWith(escapeGlob(keyPrefix)) || pattern.startsWith(keyPrefix));
}

/** The backend glob for a `keys()` glob: under the store's prefix, matched literally, unless it carries it already. */
export function prefixedStorePattern(keyPrefix: string, pattern: string): string {
  return keyPrefix === '' || patternCarriesPrefix(keyPrefix, pattern) ? pattern : escapeGlob(keyPrefix) + pattern;
}

/** Where releases up to 1.9.1 stored the keys a glob that carries the prefix matches: under the prefix twice. */
export function doubledPrefixPattern(keyPrefix: string, pattern: string): string | undefined {
  return patternCarriesPrefix(keyPrefix, pattern) ? escapeGlob(keyPrefix) + pattern : undefined;
}

/**
 * The scan for {@link doubledPrefixPattern} and a filter for what it finds: a doubled glob too long for the stores is
 * scanned by the literal start of the doubled prefix and matched in full here.
 */
export function doubledPrefixScan(
  keyPrefix: string,
  pattern: string,
): { match: string; matches: (backendKey: string) => boolean } | undefined {
  const match = doubledPrefixPattern(keyPrefix, pattern);
  if (match === undefined) return undefined;
  if (match.length <= MAX_GLOB_LENGTH) return { match, matches: () => true };
  const matchesPattern = createGlobMatcher(pattern);
  return {
    match: `${escapedGlobHead(keyPrefix + keyPrefix)}*`,
    matches: (backendKey) => backendKey.startsWith(keyPrefix) && matchesPattern(backendKey.slice(keyPrefix.length)),
  };
}

/** A backend key found by `keys(pattern)`, as the caller names it. */
export function callerKeyOf(keyPrefix: string, pattern: string, backendKey: string): string {
  return patternCarriesPrefix(keyPrefix, pattern) ? backendKey : backendKey.slice(keyPrefix.length);
}

/**
 * Sets KEYS[1] to ARGV[1], with ARGV[2] seconds of TTL when it is not empty, unless KEYS[1] or KEYS[2]
 * exists. Run as one script, a value still under the doubled key keeps a conditional write out.
 */
export const SET_IF_NEITHER_KEY_EXISTS_SCRIPT = `
if redis.call('EXISTS', KEYS[1], KEYS[2]) > 0 then return 0 end
if ARGV[2] ~= '' then redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]) else redis.call('SET', KEYS[1], ARGV[1]) end
return 1
`;

/**
 * Deletes the value a read of KEYS[1] (then of the doubled KEYS[2], when given) returned, only while it is still
 * ARGV[1]: a matching KEYS[1] goes with what KEYS[2] holds, as `delete()` drops both; returns 1 when it deleted.
 */
export const DELETE_IF_READ_EQUALS_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if current then
  if current ~= ARGV[1] then return 0 end
  if KEYS[2] then redis.call('DEL', KEYS[1], KEYS[2]) else redis.call('DEL', KEYS[1]) end
  return 1
end
if KEYS[2] and redis.call('GET', KEYS[2]) == ARGV[1] then return redis.call('DEL', KEYS[2]) end
return 0
`;

/** Sets KEYS[1] to ARGV[2] (TTL ARGV[3]) while a read of KEYS[1], else KEYS[2], is ARGV[1]; drops KEYS[2]. */
export const REPLACE_IF_READ_EQUALS_SCRIPT = `
local current = redis.call('GET', KEYS[1])
if not current and KEYS[2] then current = redis.call('GET', KEYS[2]) end
if current ~= ARGV[1] then return 0 end
if ARGV[3] ~= '' then redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3]) else redis.call('SET', KEYS[1], ARGV[2]) end
if KEYS[2] then redis.call('DEL', KEYS[2]) end
return 1
`;
