import { EarlierValuesPolicy, type EarlierValues, type EarlierValuesLogger } from '@frontmcp/utils';

import { decryptValue, deserializeBlob, encryptAndSerialize } from '../remember.crypto';
import type { RememberEntry, RememberScope, RememberServerOptions } from '../remember.types';
import { keysUnder } from './remember-owner-index';
import { keySourceAt, valueKeyPrefix, valueLocationOf } from './remember-reindex';
import type { RememberStoreInterface } from './remember-store.interface';

/** One policy per store, not per request: a refusal is logged once, and the count covers every request. */
const policies = new WeakMap<
  RememberStoreInterface,
  { mode: EarlierValues | undefined; policy: EarlierValuesPolicy }
>();

/** What `encryption.earlierValues` says about the entries of `store` that a version before 2.0.0 wrote. */
export function earlierValuesOf(
  store: RememberStoreInterface,
  config: RememberServerOptions,
  logger?: EarlierValuesLogger,
): EarlierValuesPolicy {
  const mode = config.encryption?.earlierValues;
  const known = policies.get(store);
  if (known && known.mode === mode) return known.policy;
  const policy = new EarlierValuesPolicy(
    'RememberPlugin',
    'encryption.earlierValues',
    mode,
    logger,
    'Without it, forget() gives one up, and in a session a value that is stored again replaces it.',
  );
  policies.set(store, { mode, policy });
  return policy;
}

/** Stores `bound` in place of `stored`, the entry that was read, unless it changed meanwhile. False if that failed. */
export async function rewriteEntry(
  store: RememberStoreInterface,
  policy: EarlierValuesPolicy,
  entry: { storageKey: string; stored: unknown; bound: string; ttlSeconds?: number },
): Promise<boolean> {
  const { storageKey, stored, bound, ttlSeconds } = entry;
  const text = JSON.stringify(stored);
  const storage = {
    // The entry says how long it lives; 0 and less is not written again
    ttl: async () => (ttlSeconds === undefined ? -1 : Math.max(ttlSeconds, 0)),
    get: async () => JSON.stringify(await store.getValue<unknown>(storageKey)) ?? null,
    set: async (key: string, value: string) => store.setValue(key, value, ttlSeconds),
    ...(store.replaceIfEquals && {
      setIfEquals: async (key: string, _expected: string, value: string) =>
        (await store.replaceIfEquals?.(key, stored, value, ttlSeconds)) ?? false,
    }),
  };
  return policy.rewrite(storage, storageKey, text, bound);
}

const SCOPES: readonly RememberScope[] = ['session', 'user', 'tool', 'global'];

/** How many values the pass over a store reads at once. */
const BATCH = 20;

/** How many values of a scope the pass that only counts reads, once it found one: that says what an operator has to know. */
const COUNTED_PER_SCOPE = 10_000;

/** Where a pass that found no entry of an earlier version says so, outside every scope's keys (as `__layout__` is). */
const COUNTED_MARKER_KEY = '__bound__';

/** How long a store with a defaultTTL keeps it: no TTL at all falls back to defaultTTL. */
const COUNTED_MARKER_TTL_SECONDS = 100 * 365 * 24 * 60 * 60;

/** The passes that ran or run in this process, by store. Servers that share one have a prefix each. */
const passed = new WeakMap<RememberStoreInterface, Set<string>>();

/**
 * Goes over the values a server has in a store once per process, in the background, when its memory is first used:
 * counts the entries of earlier versions and names their scopes in one warning, or, with `'rewrite'`, binds each to its
 * key. A store where it found none is not counted again.
 */
export function startEarlierEntriesPass(
  store: RememberStoreInterface,
  config: RememberServerOptions,
  logger?: EarlierValuesLogger,
): void {
  if (config.encryption?.enabled === false) return;
  const passes = passed.get(store) ?? new Set();
  const pass = JSON.stringify([config.keyPrefix, config.earlierKeyPrefix, config.encryption?.earlierValues]);
  if (passes.has(pass)) return;
  passed.set(store, passes.add(pass));
  void passEarlierEntries(store, config, logger).catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    logger?.warn(`RememberPlugin: could not look for entries of an earlier version: ${reason}`);
  });
}

/**
 * One pass: how many entries of earlier versions it found, by scope. With `'rewrite'` they are bound afterwards.
 *
 * The marker of a pass that found none saves the next count, and nothing else goes by it: a read refuses an entry of an
 * earlier version whatever it says, and `'rewrite'` goes over the store.
 */
export async function passEarlierEntries(
  store: RememberStoreInterface,
  config: RememberServerOptions,
  logger?: EarlierValuesLogger,
): Promise<Partial<Record<RememberScope, number>>> {
  const policy = earlierValuesOf(store, config, logger);
  const { keyPrefix = 'remember:', earlierKeyPrefix } = config;
  const found: Partial<Record<RememberScope, number>> = {};
  let isPartial = false;
  let failed = 0;
  const prefixes = earlierKeyPrefix === undefined ? [keyPrefix] : [keyPrefix, earlierKeyPrefix];
  // Another prefix holds other entries
  const marker = JSON.stringify(prefixes);
  const markerKey = `${keyPrefix}${COUNTED_MARKER_KEY}`;
  if (!policy.rewrites && (await store.getValue<unknown>(markerKey)) === marker) return found;
  for (const prefix of prefixes) {
    for (const scope of SCOPES) {
      const keys = await keysUnder(store, prefix, valueKeyPrefix(prefix, scope));
      for (let start = 0; start < keys.length; start += BATCH) {
        if (!policy.rewrites && start >= COUNTED_PER_SCOPE && Object.keys(found).length > 0) {
          isPartial = true;
          break;
        }
        const batch = keys.slice(start, start + BATCH);
        const earlier = await Promise.all(batch.map((key) => passEntry(store, config, policy, { prefix, scope, key })));
        const count = earlier.filter((entry) => entry !== 'none').length;
        failed += earlier.filter((entry) => entry === 'failed').length;
        if (count > 0) found[scope] = (found[scope] ?? 0) + count;
      }
    }
  }
  if (Object.keys(found).length === 0) {
    await store.setValue(markerKey, marker, config.defaultTTL ? COUNTED_MARKER_TTL_SECONDS : undefined);
    return found;
  }
  const scopes = SCOPES.filter((scope) => found[scope]).map((scope) => `${scope} ${found[scope]}`);
  const what = `${isPartial ? 'at least ' : ''}the following entries of an earlier version: ${scopes.join(', ')}`;
  if (failed > 0) {
    logger?.warn(
      `RememberPlugin: found ${what}. ${failed} of them could not be bound: keep encryption.earlierValues: 'rewrite' ` +
        'for another start.',
    );
    return found;
  }
  logger?.warn(
    policy.rewrites
      ? `RememberPlugin: bound ${what}. Remove encryption.earlierValues: 'rewrite' now.`
      : `RememberPlugin: the store holds ${what}. They are not opened, and only forget() lets another value take ` +
          "their place, but in a session they read as missing. To keep them, start once with encryption.earlierValues: 'rewrite'.",
  );
  return found;
}

/**
 * Whether the value is a readable entry of an earlier version. With `'rewrite'` it is stored again, bound to its key:
 * `'failed'` is one the store did not take.
 */
async function passEntry(
  store: RememberStoreInterface,
  config: RememberServerOptions,
  policy: EarlierValuesPolicy,
  { prefix, scope, key }: { prefix: string; scope: RememberScope; key: string },
): Promise<'none' | 'found' | 'failed'> {
  const location = valueLocationOf(prefix, key, scope);
  const stored = location && (await store.getValue<unknown>(key));
  if (!stored) return 'none';
  const blob = deserializeBlob(typeof stored === 'string' ? stored : JSON.stringify(stored));
  if (!blob || blob.v !== undefined) return 'none';
  const keySource = keySourceAt(location, config);
  const entry = await decryptValue<RememberEntry>(blob, keySource);
  const now = Date.now();
  if (!entry || (entry.expiresAt !== undefined && entry.expiresAt <= now)) return 'none';
  if (policy.rewrites) {
    const bound = await encryptAndSerialize(entry, keySource, key);
    const ttlSeconds = entry.expiresAt === undefined ? undefined : Math.ceil((entry.expiresAt - now) / 1000);
    if (!(await rewriteEntry(store, policy, { storageKey: key, stored, bound, ttlSeconds }))) return 'failed';
  }
  return 'found';
}
