/**
 * Concurrent WAG registry writes against one token storage, as several server instances would make them: each writer
 * is its own `WagRegistry`, with its own cache and revision marks. Runs in the Cloudflare fixture on D1 and the
 * Durable Object store, and in the Redis e2e on Redis and Upstash; every backend must answer
 * {@link WAG_REGISTRY_RACE_EXPECTATION}.
 */
import {
  openWagRegistryIdRecord,
  openWagRegistryRecord,
  WAG_REGISTRY_ISSUER_KEY_PREFIX,
  WagRegistry,
  wagRegistryIdKey,
  wagRegistryIssuerKey,
  wagRegistryMacKey,
  type WagRegistryActor,
  type WagRegistryRecord,
  type WagStoredEntry,
} from '@frontmcp/auth';
import type { StorageAdapter } from '@frontmcp/utils';

/** Parallel writers per race; a write retries its compare-and-set up to 8 times, so 8 writers always finish. */
export const WAG_REGISTRY_RACE_WRITERS = 8;

const MAC_SECRET = 'wag-registry-race-secret-of-at-least-32-bytes';
const RACE_SCOPES = ['race.read', 'race.write'];

/** What one backend did in each race. */
export interface WagRegistryRaceSummary {
  /** Eight adds of distinct entries on one issuer. */
  adds: RaceOutcome & { ids: string[]; revision: number; claimsOnIssuer: number };
  /** Eight updates, one per entry, of the same issuer record. */
  updates: RaceOutcome & { versions: number[]; patched: number; revision: number };
  /** Four entries, each disabled and updated at once. */
  disableAndUpdate: RaceOutcome & {
    raced: Array<{ status: string; version: number; scopes: string[] }>;
    untouched: Array<{ status: string; version: number }>;
    revision: number;
  };
  /** Two adds of one id on two issuers. */
  sameIdAcrossIssuers: RaceOutcome & { claimedForWinner: boolean; entriesOnWinner: number; entriesOnLoser: number };
  /** Two adds of one id on one issuer. */
  sameIdOnOneIssuer: RaceOutcome & { entries: number; revision: number };
  /** Two adds of different ids whose entries overlap on one issuer. */
  overlappingAdds: RaceOutcome & { entries: number };
  /** Whether a compare-and-set on an issuer record was refused at least once: the writers really raced. */
  contended: boolean;
  /** Every entry a fresh instance lists for this run, by id, each once. */
  listedIds: string[];
  /** Error log lines of every writer; a record that failed its checks would show here. */
  errors: string[];
}

interface RaceOutcome {
  fulfilled: number;
  /** The error name of each refused write. */
  refused: string[];
}

/** The ids a run with `runId` writes. */
export function wagRegistryRaceIds(runId: string): string[] {
  const ids: string[] = [];
  for (let writer = 1; writer <= WAG_REGISTRY_RACE_WRITERS; writer++) ids.push(`${runId}-w${writer}`);
  return ids;
}

/** The summary every backend must give for a run with `runId`. */
export function wagRegistryRaceExpectation(runId: string): WagRegistryRaceSummary {
  const writers = WAG_REGISTRY_RACE_WRITERS;
  const disabledEntry = { status: 'disabled', version: 4, scopes: ['race.write'] };
  const activeEntry = { status: 'active', version: 2 };
  return {
    adds: {
      fulfilled: writers,
      refused: [],
      ids: wagRegistryRaceIds(runId),
      revision: writers,
      claimsOnIssuer: writers,
    },
    updates: {
      fulfilled: writers,
      refused: [],
      versions: new Array<number>(writers).fill(2),
      patched: writers,
      revision: 2 * writers,
    },
    disableAndUpdate: {
      fulfilled: writers,
      refused: [],
      raced: new Array(writers / 2).fill(disabledEntry),
      untouched: new Array(writers / 2).fill(activeEntry),
      revision: 3 * writers,
    },
    sameIdAcrossIssuers: {
      fulfilled: 1,
      refused: ['RegistryConflictError'],
      claimedForWinner: true,
      entriesOnWinner: 1,
      entriesOnLoser: 0,
    },
    sameIdOnOneIssuer: { fulfilled: 1, refused: ['RegistryConflictError'], entries: 1, revision: 1 },
    overlappingAdds: { fulfilled: 1, refused: ['RegistryValidationError'], entries: 1 },
    contended: true,
    listedIds: [`${runId}-twin`, `${runId}-twin-same`, ...wagRegistryRaceIds(runId)].sort(),
    errors: [],
  };
}

const admin: WagRegistryActor = {
  sub: 'race-admin',
  kind: 'person',
  registryAdmin: true,
  confirm: async () => true,
};

/** Run every race on `store`; `runId` keeps the issuers and ids of one run apart from another's. */
export async function runWagRegistryRaces(store: StorageAdapter, runId: string): Promise<WagRegistryRaceSummary> {
  const macKey = wagRegistryMacKey(new TextEncoder().encode(MAC_SECRET));
  const errors: string[] = [];
  const refusals = { onIssuerRecords: 0 };
  const countedStore = countingIssuerRecordRefusals(store, refusals);
  const newInstance = () =>
    new WagRegistry({
      store: countedStore,
      macKey,
      options: { admins: { roles: { any: ['registry-admin'] } } },
      staticEntries: [],
      allowedScopes: RACE_SCOPES,
      maxAccessTokenTtlSeconds: 3600,
      audit: () => undefined,
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: (message: string) => errors.push(message),
      },
      production: false,
    });
  const writers = Array.from({ length: WAG_REGISTRY_RACE_WRITERS }, newInstance);
  const ids = wagRegistryRaceIds(runId);
  const issuer = `https://${runId}.race.wag.example.test`;
  const readRecord = async (recordIssuer: string): Promise<WagRegistryRecord | undefined> => {
    const key = wagRegistryIssuerKey(recordIssuer);
    const raw = await store.get(key);
    if (raw === null) return undefined;
    const opened = openWagRegistryRecord(key, raw, macKey);
    if ('problem' in opened) throw new Error(`the record of ${recordIssuer} does not open: ${opened.problem}`);
    return opened.value;
  };
  const claimedIssuer = async (id: string): Promise<string | undefined> => {
    const key = wagRegistryIdKey(id);
    const raw = await store.get(key);
    if (raw === null) return undefined;
    const opened = openWagRegistryIdRecord(key, raw, macKey);
    return 'problem' in opened ? undefined : opened.value.issuer;
  };
  const entryOf = (record: WagRegistryRecord | undefined, id: string): WagStoredEntry | undefined =>
    record?.entries.find((entry) => entry.id === id);

  const added = await Promise.allSettled(
    ids.map((id, index) =>
      writers[index].add(admin, { id, issuer, discovery: true, match: { claim: 'workspace', value: id } }),
    ),
  );
  const afterAdds = await readRecord(issuer);
  const claimIssuers = await Promise.all(ids.map(claimedIssuer));

  const updated = await Promise.allSettled(
    ids.map((id, index) => writers[index].update(admin, id, { scopes: ['race.read'] })),
  );
  const afterUpdates = await readRecord(issuer);

  const racedIds = ids.slice(0, ids.length / 2);
  const untouchedIds = ids.slice(ids.length / 2);
  const disabledAndUpdated = await Promise.allSettled(
    racedIds.flatMap((id, index) => [
      writers[2 * index].disable(admin, id),
      writers[2 * index + 1].update(admin, id, { scopes: ['race.write'] }),
    ]),
  );
  const afterDisables = await readRecord(issuer);

  const twinId = `${runId}-twin`;
  const twinIssuers = [`https://${runId}-a.race.wag.example.test`, `https://${runId}-b.race.wag.example.test`];
  const twins = await Promise.allSettled(
    twinIssuers.map((twinIssuer, index) =>
      writers[index].add(admin, { id: twinId, issuer: twinIssuer, discovery: true }),
    ),
  );
  const twinWinner = twins.findIndex((result) => result.status === 'fulfilled');
  const winnerIssuer = twinIssuers[twinWinner] ?? '';
  const loserIssuer = twinIssuers[1 - twinWinner] ?? '';

  const sameIssuerId = `${runId}-twin-same`;
  const sameIssuer = `https://${runId}-same.race.wag.example.test`;
  const sameIssuerTwins = await Promise.allSettled(
    [0, 1].map((index) => writers[index].add(admin, { id: sameIssuerId, issuer: sameIssuer, discovery: true })),
  );
  const sameIssuerRecord = await readRecord(sameIssuer);

  // Ids outside the run prefix, so the listing below does not depend on which add won
  const overlapIssuer = `https://${runId}-overlap.race.wag.example.test`;
  const overlapping = await Promise.allSettled(
    ['a', 'b'].map((suffix, index) =>
      writers[index].add(admin, {
        id: `overlap-${runId}-${suffix}`,
        issuer: overlapIssuer,
        discovery: true,
        match: { claim: 'workspace', value: 'shared' },
      }),
    ),
  );
  const overlapRecord = await readRecord(overlapIssuer);

  const listed = await newInstance().list(admin, { limit: 200 });
  const runPrefix = `${runId}-`;

  return {
    adds: {
      ...outcomeOf(added),
      ids: (afterAdds?.entries ?? []).map((entry) => entry.id).sort(),
      revision: afterAdds?.revision ?? 0,
      claimsOnIssuer: claimIssuers.filter((claimed) => claimed === issuer).length,
    },
    updates: {
      ...outcomeOf(updated),
      versions: ids.map((id) => entryOf(afterUpdates, id)?.version ?? 0),
      patched: ids.filter((id) => entryOf(afterUpdates, id)?.scopes?.join(' ') === 'race.read').length,
      revision: afterUpdates?.revision ?? 0,
    },
    disableAndUpdate: {
      ...outcomeOf(disabledAndUpdated),
      raced: racedIds.map((id) => {
        const entry = entryOf(afterDisables, id);
        return { status: entry?.status ?? 'missing', version: entry?.version ?? 0, scopes: entry?.scopes ?? [] };
      }),
      untouched: untouchedIds.map((id) => {
        const entry = entryOf(afterDisables, id);
        return { status: entry?.status ?? 'missing', version: entry?.version ?? 0 };
      }),
      revision: afterDisables?.revision ?? 0,
    },
    sameIdAcrossIssuers: {
      ...outcomeOf(twins),
      claimedForWinner: (await claimedIssuer(twinId)) === winnerIssuer,
      entriesOnWinner: (await readRecord(winnerIssuer))?.entries.length ?? 0,
      entriesOnLoser: (await readRecord(loserIssuer))?.entries.length ?? 0,
    },
    sameIdOnOneIssuer: {
      ...outcomeOf(sameIssuerTwins),
      entries: sameIssuerRecord?.entries.length ?? 0,
      revision: sameIssuerRecord?.revision ?? 0,
    },
    overlappingAdds: { ...outcomeOf(overlapping), entries: overlapRecord?.entries.length ?? 0 },
    contended: refusals.onIssuerRecords > 0,
    listedIds: listed.entries.map((entry) => entry.id).filter((id) => id.startsWith(runPrefix)),
    errors,
  };
}

/** `store`, counting each compare-and-set on an issuer record that another writer's change refused. */
function countingIssuerRecordRefusals(store: StorageAdapter, refusals: { onIssuerRecords: number }): StorageAdapter {
  const counted = async (key: string, write: () => Promise<boolean>): Promise<boolean> => {
    const written = await write();
    if (!written && key.startsWith(WAG_REGISTRY_ISSUER_KEY_PREFIX)) refusals.onIssuerRecords++;
    return written;
  };
  return new Proxy(store, {
    get(target, property) {
      if (property === 'setIfEquals') {
        return (key: string, expected: string, value: string) =>
          counted(key, () => target.setIfEquals?.(key, expected, value) ?? Promise.resolve(false));
      }
      if (property === 'setIfAbsent') {
        return (key: string, value: string) =>
          counted(key, () => target.setIfAbsent?.(key, value) ?? Promise.resolve(false));
      }
      const member: unknown = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
}

function outcomeOf(results: ReadonlyArray<PromiseSettledResult<unknown>>): RaceOutcome {
  const refused: string[] = [];
  for (const result of results) {
    if (result.status === 'rejected') refused.push(errorName(result.reason));
  }
  return { fulfilled: results.length - refused.length, refused };
}

function errorName(reason: unknown): string {
  return reason instanceof Error ? reason.name : String(reason);
}
