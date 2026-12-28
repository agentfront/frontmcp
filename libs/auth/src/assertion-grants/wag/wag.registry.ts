import {
  base64urlDecode,
  base64urlEncode,
  canonicalJson,
  randomBytes,
  randomUUID,
  sha256Base64url,
  StorageNotSupportedError,
  type StorageAdapter,
} from '@frontmcp/utils';

import { noopAuthLogger, type AuthLogger } from '../../common/auth-logger.interface';
import { assertionGrantsConfigProblem } from '../assertion-grants.config';
import { WAG_PROFILE } from '../assertion-grants.constants';
import type { AssertionGrantEntry, AssertionGrantEntryFields } from '../assertion-grants.types';
import { wagEntryOverlap } from './wag.config';
import { intersectWagScopes } from './wag.policy';
import {
  RegistryConflictError,
  RegistryForbiddenError,
  RegistryUnreadableError,
  RegistryValidationError,
} from './wag.registry.errors';
import {
  openWagRegistryIdRecord,
  openWagRegistryRecord,
  resealWagRegistryValue,
  sealWagRegistryValue,
  WAG_REGISTRY_ID_KEY_PREFIX,
  WAG_REGISTRY_ISSUER_KEY_PREFIX,
  WAG_REGISTRY_SCHEMA_VERSION,
  wagRegistryIdKey,
  wagRegistryIssuerKey,
  type WagRegistryIdRecord,
  type WagRegistryRecord,
} from './wag.registry.record';
import {
  grantFieldsOf,
  inputFieldsOf,
  isPlainObject,
  isStringArray,
  wagRegistryAddInput,
  wagRegistryPatchedInput,
  wagRegistryScopeTenants,
  wagStoredEntryPolicy,
  type WagRegistryWriteLimits,
} from './wag.registry.rules';
import type {
  WagActivationRule,
  WagRegistryAction,
  WagRegistryActor,
  WagRegistryAddResult,
  WagRegistryAuditRecord,
  WagRegistryEntryInput,
  WagRegistryOptions,
  WagRegistryPage,
  WagRegistryScopesFor,
  WagStoredEntry,
} from './wag.registry.types';
import { WAG_ENTRY_BINDING_KEY_PREFIX } from './wag.store';
import type { WagGrantEntry } from './wag.types';
import type { WagEntryStatus } from './wag.verifier';

/** Compare-and-set attempts before a write gives up on a record that keeps changing. */
const MAX_WRITE_ATTEMPTS = 8;

/** Issuers whose record an instance keeps between reads. */
const MAX_CACHED_ISSUERS = 1_000;

/** Bytes of an activation value: 256 random bits. */
const ACTIVATION_VALUE_BYTES = 32;

/** How long an id claim without an entry is kept before a later add may take the id: far above any add's confirmation. */
export const WAG_REGISTRY_ID_CLAIM_GRACE_MS = 60 * 60_000;

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

/**
 * What a registry reads and writes, and the server rules a write is checked against.
 * @experimental
 */
export interface WagRegistryDeps {
  /** The token storage; it must offer `setIfEquals` and `setIfAbsent`. */
  store: StorageAdapter;
  /** The record MAC key ({@link wagRegistryMacKey}); every write is sealed with it. */
  macKey: Uint8Array;
  /** The MAC keys of `registry.previousSecrets`: a value sealed with one is read, and sealed again with `macKey`. */
  previousMacKeys?: readonly Uint8Array[];
  options: WagRegistryOptions;
  /** Every static `auth.assertionGrants` entry, of any profile. */
  staticEntries: readonly AssertionGrantEntry[];
  /** `allowedScopes`, the tenant scopes when `registry.scopesFor` is unset. */
  allowedScopes?: readonly string[];
  /** The server's access-token lifetime, in seconds. */
  maxAccessTokenTtlSeconds: number;
  logger?: AuthLogger;
  /** Where each audit record goes; a structured info log line when unset. */
  audit?: (record: WagRegistryAuditRecord) => void;
  now?: () => number;
  /** Whether `NODE_ENV` is `production`; read from the environment when unset. */
  production?: boolean;
  /** Whether the server writes a tenant into WAG tokens (`auth.tenant`); default true. */
  tenantsAllowed?: boolean;
  /** Whether `auth.tenant` reads a tenant back from the WAG tokens that carry it; checked before every write. */
  tenantReadsBack?: (tenant: string) => boolean;
}

interface CachedIssuer {
  raw: string | null;
  /** The revision of the record read; unset for a missing or unreadable record. */
  revision?: number;
  /** Set when the record failed its checks: its entries are unknown. */
  unreadable?: true;
  checkedAt: number;
  entries: WagGrantEntry[];
}

/** An id claim an add wrote, with the stored value that only that add's writes match. */
interface IdClaim {
  key: string;
  sealed: string;
  index: WagRegistryIdRecord;
}

interface OpenedRecord {
  record: WagRegistryRecord;
  sealedWithPreviousKey: boolean;
}

interface Change<T> {
  record: WagRegistryRecord;
  result: T;
  audit?: Omit<WagRegistryAuditRecord, 'time'>;
  /** What the person confirms: the action, the entry and its version or content. */
  writeKey?: string;
  /** A retry after another write still carries out what was confirmed: true for disable and remove. */
  confirmedWhateverTheVersion?: true;
}

/**
 * The `wag` entries kept in the token storage: one sealed record per issuer, written by compare-and-set, read through
 * {@link entriesFor} on every token request, and written by person callers with confirmation and one audit record.
 *
 * Each instance remembers the highest revision it read or wrote per issuer and refuses a record with a lower one. A
 * record that goes missing after that reads as no entries (the registry never deletes one, so the store lost it), and
 * the revision is kept: a lower one put back later is still refused, and this instance writes above it.
 * @experimental
 */
export class WagRegistry {
  private readonly cache = new Map<string, CachedIssuer>();
  private readonly storedOf = new WeakMap<WagGrantEntry, WagStoredEntry>();
  private readonly changeListeners: Array<(entryIds: readonly string[]) => void> = [];
  private readonly staticWagEntries: readonly WagGrantEntry[];
  private readonly logger: AuthLogger;
  private readonly now: () => number;
  /** The current MAC key first, then those of the previous secrets. */
  private readonly macKeys: readonly Uint8Array[];
  /** The highest revision this instance read or wrote, per issuer record key. */
  private readonly newestRevisions = new Map<string, number>();
  /** The issuers whose record was found sealed with a previous secret, each warned about once. */
  private readonly previousKeyIssuers = new Set<string>();

  constructor(private readonly deps: WagRegistryDeps) {
    this.logger = deps.logger ?? noopAuthLogger;
    this.now = deps.now ?? Date.now;
    this.staticWagEntries = deps.staticEntries.filter((entry): entry is WagGrantEntry => entry.profile === WAG_PROFILE);
    this.macKeys = [deps.macKey, ...(deps.previousMacKeys ?? [])];
  }

  // Lookup, per token request and per session verification

  /**
   * The stored entries on `issuer`, of any status, read again once `maxStalenessSeconds` passed; none when it has no
   * record.
   * @throws RegistryUnreadableError when the record fails its checks, so its entries are unknown
   */
  async entriesFor(issuer: string): Promise<readonly WagGrantEntry[]> {
    const cached = this.cache.get(issuer);
    const staleAfterMs = (this.deps.options.maxStalenessSeconds ?? 0) * 1000;
    if (cached && staleAfterMs > 0 && this.now() - cached.checkedAt < staleAfterMs) return entriesOf(cached);
    const key = wagRegistryIssuerKey(issuer);
    const raw = await this.deps.store.get(key);
    if (cached && cached.raw === raw && !this.olderThanSeen(key, cached.revision)) {
      cached.checkedAt = this.now();
      return entriesOf(cached);
    }
    const previous = cached?.entries ?? [];
    if (raw === null) {
      this.noteMissing(key);
      this.remember(issuer, { raw, checkedAt: this.now(), entries: [] }, previous);
      return [];
    }
    const read = await this.readStored(key, raw, 'its entries are unknown, and token requests for them fail');
    if (read === undefined) {
      this.remember(issuer, { raw, unreadable: true, checkedAt: this.now(), entries: [] }, previous);
      throw new RegistryUnreadableError();
    }
    const entries = read.record.entries.map((stored) => this.grantEntryOf(stored));
    // A write this instance made while the record was read is newer, so the next lookup reads it again
    const checkedAt = this.olderThanSeen(key, read.record.revision) ? Number.NEGATIVE_INFINITY : this.now();
    this.remember(issuer, { raw: read.raw, revision: read.record.revision, checkedAt, entries }, previous);
    return entries;
  }

  /** Whether a stored entry issues tokens; undefined for an entry this registry does not hold, such as a static one. */
  statusOf(entry: WagGrantEntry): WagEntryStatus | undefined {
    return this.storedOf.get(entry)?.status;
  }

  /** The `aud_tenant` rule of a stored entry that has an activation value. */
  activationOf(entry: WagGrantEntry): WagActivationRule | undefined {
    const stored = this.storedOf.get(entry);
    if (stored?.activationSha256 === undefined) return undefined;
    return { sha256: stored.activationSha256, required: stored.requiresActivationAudTenant === true };
  }

  /** Activate a pending entry at the verified version after the overlap checks; false on a conflict, a throw on a read failure. */
  async activate(entry: WagGrantEntry, grantSubject: string, requestId?: string): Promise<boolean> {
    const stored = this.storedOf.get(entry);
    if (stored?.status !== 'pending') return false;
    try {
      return await this.mutate(stored.issuer, (record) => {
        const current = record.entries.find((candidate) => candidate.id === stored.id);
        if (current?.status !== 'pending' || current.version !== stored.version) {
          throw new RegistryConflictError(`registry entry '${stored.id}' is no longer pending at that version`);
        }
        const conflict = this.conflictWithOthers(current, record);
        if (conflict) throw new RegistryConflictError(conflict);
        const after: WagStoredEntry = {
          ...current,
          status: 'active',
          requiresActivationAudTenant: true,
          version: current.version + 1,
          updatedAt: this.isoNow(),
        };
        return {
          record: withEntry(record, after),
          result: true,
          audit: auditOf('activate', `wag:${current.id}:${grantSubject}`, current, after, requestId),
        };
      });
    } catch (error) {
      if (!(error instanceof RegistryConflictError)) throw error;
      this.logger.error(
        `WAG registry entry '${stored.id}' stays pending: a grant carried its activation value, but ${errorText(error)}`,
      );
      return false;
    }
  }

  /**
   * Whether a token issued for `entryId` on `issuer` is still good: a static entry, or an active stored one.
   * @throws RegistryUnreadableError when the issuer's record fails its checks: liveness is unknown, not revoked
   */
  async isLive(entryId: string, issuer: string): Promise<boolean> {
    if (this.staticWagEntries.some((entry) => entry.id === entryId && entry.issuer === issuer)) return true;
    const entries = await this.entriesFor(issuer);
    const entry = entries.find((candidate) => candidate.id === entryId);
    return entry !== undefined && this.statusOf(entry) === 'active';
  }

  /** Call `listener` with the ids of stored entries an instance saw change or go, so their keys are dropped. */
  onEntriesChanged(listener: (entryIds: readonly string[]) => void): void {
    this.changeListeners.push(listener);
  }

  // Writes

  /** Add an entry: active for a registry admin, pending (with its activation value, returned once) otherwise. */
  async add(actor: WagRegistryActor, input: unknown): Promise<WagRegistryAddResult> {
    this.assertWriter(actor);
    const checked = await wagRegistryAddInput(input, actor, (entry) => this.limitsFor(actor, entry));
    if ('problems' in checked) throw new RegistryValidationError(checked.problems);
    const { entry } = checked;
    await this.assertIdUnused(entry.id);
    let claim = await this.claimId(entry);
    const activationValue = actor.registryAdmin ? undefined : base64urlEncode(randomBytes(ACTIVATION_VALUE_BYTES));
    let stored: WagStoredEntry;
    try {
      stored = await this.mutate(
        entry.issuer,
        (record) => {
          if (record.entries.some((existing) => existing.id === entry.id)) {
            throw new RegistryConflictError(`registry entry id '${entry.id}' is taken`);
          }
          const created = this.newEntry(entry, actor, activationValue);
          const conflict = this.conflictWithOthers(created, record);
          if (conflict) this.refuseConflict(entry.id, conflict);
          return {
            record: withEntry(record, created),
            result: created,
            audit: auditOf('add', actor.sub, null, created, actor.requestId, actor.tenant),
            writeKey: writeKeyOf('add', entry.id, entry),
          };
        },
        async (writeKey) => {
          await this.confirm(
            actor,
            `Add the workload identity provider '${entry.issuer}' as registry entry '${entry.id}'?`,
            writeKey,
          );
          claim = await this.renewClaim(claim);
        },
      );
    } catch (error) {
      await this.releaseId(claim);
      throw error;
    }
    await this.settleWrittenClaim(claim);
    return { entry: stored, ...(activationValue !== undefined && { activationValue }) };
  }

  /** Change the mutable fields of an entry; `id`, `issuer`, `match` and `tenant` never change. */
  async update(actor: WagRegistryActor, id: string, patch: unknown): Promise<WagStoredEntry> {
    this.assertWriter(actor);
    const issuer = await this.issuerOf(id);
    return this.mutate(
      issuer,
      async (record) => {
        const current = this.entryForWrite(actor, record, id);
        const checked = await wagRegistryPatchedInput(current, patch, actor, (entry) => this.limitsFor(actor, entry));
        if ('problems' in checked) throw new RegistryValidationError(checked.problems);
        const after: WagStoredEntry = {
          ...managedFieldsOf(current),
          ...checked.entry,
          version: current.version + 1,
          updatedAt: this.isoNow(),
        };
        if (after.status !== 'disabled') {
          const conflict = this.conflictWithOthers(after, record);
          if (conflict) this.refuseConflict(id, conflict);
        }
        return {
          record: withEntry(record, after),
          result: after,
          audit: auditOf('update', actor.sub, current, after, actor.requestId, actor.tenant),
          writeKey: writeKeyOf('update', id, checked.entry),
        };
      },
      (writeKey) => this.confirm(actor, `Change registry entry '${id}'?`, writeKey),
    );
  }

  /** Make a pending or disabled entry active, only at `version` when it is given; registry admins only. */
  async approve(actor: WagRegistryActor, id: string, options: { version?: number } = {}): Promise<WagStoredEntry> {
    this.assertWriter(actor);
    if (!actor.registryAdmin) throw new RegistryForbiddenError('Only a registry administrator approves an entry');
    if (!isPlainObject(options)) throw new RegistryValidationError(['the options must be an object']);
    const { version } = options;
    if (version !== undefined && !Number.isInteger(version)) {
      throw new RegistryValidationError(['version must be an integer']);
    }
    const issuer = await this.issuerOf(id);
    let expectedVersion = version;
    return this.mutate(
      issuer,
      (record) => {
        const current = this.entryForWrite(actor, record, id);
        if (current.status === 'active') throw new RegistryConflictError(`registry entry '${id}' is already active`);
        // The one the caller named, or the one the prompt named when the entry changed while it was confirmed
        expectedVersion ??= current.version;
        if (expectedVersion !== current.version) {
          throw new RegistryConflictError(
            `registry entry '${id}' is at version ${current.version}, not ${expectedVersion}; read the entry and try again`,
          );
        }
        const after: WagStoredEntry = {
          ...current,
          status: 'active',
          version: current.version + 1,
          updatedAt: this.isoNow(),
        };
        const conflict = this.conflictWithOthers(after, record);
        if (conflict) this.refuseConflict(id, conflict);
        return {
          record: withEntry(record, after),
          result: after,
          audit: auditOf('approve', actor.sub, current, after, actor.requestId, actor.tenant),
          writeKey: writeKeyOf('approve', id, current.version),
        };
      },
      (writeKey) =>
        this.confirm(
          actor,
          `Approve version ${expectedVersion} of registry entry '${id}', so it issues tokens?`,
          writeKey,
        ),
    );
  }

  /** Stop an entry from issuing tokens; issued tokens stop within `maxStalenessSeconds`. */
  async disable(actor: WagRegistryActor, id: string): Promise<WagStoredEntry> {
    this.assertWriter(actor);
    const issuer = await this.issuerOf(id);
    return this.mutate(
      issuer,
      (record) => {
        const current = this.entryForWrite(actor, record, id);
        const after: WagStoredEntry = {
          ...current,
          status: 'disabled',
          version: current.version + 1,
          updatedAt: this.isoNow(),
        };
        return {
          record: withEntry(record, after),
          result: after,
          audit: auditOf('disable', actor.sub, current, after, actor.requestId, actor.tenant),
          writeKey: writeKeyOf('disable', id, current.version),
          confirmedWhateverTheVersion: true,
        };
      },
      (writeKey) => this.confirm(actor, `Disable registry entry '${id}'? Its tokens stop working.`, writeKey),
    );
  }

  /** Remove an entry and tombstone its id, which is never used again. */
  async remove(actor: WagRegistryActor, id: string): Promise<void> {
    this.assertWriter(actor);
    const issuer = await this.settledIssuerOf(id);
    await this.mutate(
      issuer,
      (record) => {
        const current = this.entryForWrite(actor, record, id);
        return {
          record: { ...record, entries: record.entries.filter((entry) => entry.id !== id) },
          result: undefined,
          audit: auditOf('remove', actor.sub, current, null, actor.requestId, actor.tenant),
          writeKey: writeKeyOf('remove', id, current.version),
          confirmedWhateverTheVersion: true,
        };
      },
      (writeKey) => this.confirm(actor, `Remove registry entry '${id}'? Its id cannot be used again.`, writeKey),
    );
    await this.tombstone(id, issuer);
  }

  /**
   * The entry with `id`, when the caller may see it: a registry admin any, a tenant admin their tenant's.
   * @throws RegistryUnreadableError when its issuer's record fails its checks
   */
  async get(actor: WagRegistryActor, id: string): Promise<WagStoredEntry | undefined> {
    this.assertPerson(actor);
    const index = await this.readId(id);
    if (!index || index.removed) return undefined;
    const record = await this.readRecord(index.issuer);
    const entry = record?.entries.find((candidate) => candidate.id === id);
    return entry && this.visibleTo(actor, entry) ? entry : undefined;
  }

  /**
   * The entries the caller may see, by id, `limit` (default 50, max 200) at a time; a record that fails its checks is
   * logged and left out.
   */
  async list(actor: WagRegistryActor, options: { cursor?: string; limit?: number } = {}): Promise<WagRegistryPage> {
    this.assertPerson(actor);
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_PAGE_SIZE), 1), MAX_PAGE_SIZE);
    const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
    const keys = await this.deps.store.keys(`${WAG_REGISTRY_ISSUER_KEY_PREFIX}*`);
    const visible: WagStoredEntry[] = [];
    for (const key of keys) {
      const raw = await this.deps.store.get(key);
      if (raw === null) continue;
      const read = await this.readStored(key, raw, 'its entries are left out of the list');
      if (read) visible.push(...read.record.entries.filter((entry) => this.visibleTo(actor, entry)));
    }
    const sorted = visible.filter((entry) => after === undefined || entry.id > after).sort(byId);
    const page = sorted.slice(0, limit);
    const last = page[page.length - 1];
    return { entries: page, ...(sorted.length > limit && last && { cursor: encodeCursor(last.id) }) };
  }

  // Startup

  /**
   * Disable every stored entry that overlaps a static one, with an error log naming both; returns their ids. It reads
   * every record, so one sealed with a previous secret is sealed again with the current one.
   */
  async disableOverlapsWithStatic(): Promise<string[]> {
    const disabled: string[] = [];
    const keys = await this.deps.store.keys(`${WAG_REGISTRY_ISSUER_KEY_PREFIX}*`);
    for (const key of keys) {
      const raw = await this.deps.store.get(key);
      if (raw === null) continue;
      const read = await this.readStored(key, raw, 'its entries are not checked against the static entries');
      if (read === undefined) continue;
      const overlapping = read.record.entries.filter(
        (entry) => entry.status !== 'disabled' && this.staticOverlapOf(entry) !== undefined,
      );
      const first = overlapping[0];
      if (first === undefined) continue;
      const ids = await this.disableAll(
        first.issuer,
        overlapping.map((entry) => entry.id),
      );
      disabled.push(...ids);
    }
    return disabled;
  }

  /** Seal every issuer and id record found under a previous secret again; returns how many are still not on the current one. */
  async resealWithCurrentSecret(): Promise<number> {
    if (this.macKeys.length === 1) return 0;
    let notResealed = 0;
    for (const key of await this.deps.store.keys(`${WAG_REGISTRY_ISSUER_KEY_PREFIX}*`)) {
      if (!(await this.sealedWithCurrentSecret(key, openWagRegistryRecord))) notResealed++;
    }
    for (const key of await this.deps.store.keys(`${WAG_REGISTRY_ID_KEY_PREFIX}*`)) {
      if (!(await this.sealedWithCurrentSecret(key, openWagRegistryIdRecord))) notResealed++;
    }
    return notResealed;
  }

  /** The ids among `ids` that a stored entry holds or held, which a static entry cannot take. */
  async storedIdsAmong(ids: readonly string[]): Promise<string[]> {
    const taken: string[] = [];
    for (const id of ids) {
      if (await this.deps.store.exists(wagRegistryIdKey(id))) taken.push(id);
    }
    return taken;
  }

  // Internals

  /** Whether the value at `key` is sealed with the current secret, after sealing it again when a previous one did. */
  private async sealedWithCurrentSecret(
    key: string,
    open: (
      key: string,
      raw: string,
      macKeys: readonly Uint8Array[],
    ) => { problem: string } | { sealedWithPreviousKey: boolean },
  ): Promise<boolean> {
    const raw = await this.deps.store.get(key);
    if (raw === null) return true;
    const opened = open(key, raw, this.macKeys);
    if ('problem' in opened) {
      this.logger.error(`The WAG registry value ${key} was not sealed again (${opened.problem})`);
      return false;
    }
    if (!opened.sealedWithPreviousKey) return true;
    return (await this.resealValue(key, raw)) !== undefined;
  }

  private async disableAll(issuer: string, ids: readonly string[]): Promise<string[]> {
    const audits: Array<Omit<WagRegistryAuditRecord, 'time'>> = [];
    const changed = await this.mutate(issuer, (record) => {
      audits.length = 0;
      const done: string[] = [];
      const entries = record.entries.map((entry) => {
        const staticEntry =
          ids.includes(entry.id) && entry.status !== 'disabled' ? this.staticOverlapOf(entry) : undefined;
        if (staticEntry === undefined) return entry;
        this.logger.error(
          `WAG registry entry '${entry.id}' overlaps the auth.assertionGrants entry '${staticEntry.id ?? staticEntry.issuer}' ` +
            'and was disabled; remove one of them',
        );
        const after: WagStoredEntry = {
          ...entry,
          status: 'disabled',
          version: entry.version + 1,
          updatedAt: this.isoNow(),
        };
        audits.push(auditOf('overlap-disable', 'server', entry, after));
        done.push(entry.id);
        return after;
      });
      return { record: { ...record, entries }, result: done };
    });
    for (const audit of audits) this.emitAudit(audit);
    return changed;
  }

  /** The static entry a stored entry overlaps (same id, or the per-issuer and tenant rules), or undefined. */
  private staticOverlapOf(entry: WagStoredEntry): AssertionGrantEntry | undefined {
    const fields = fieldsOf(entry);
    return this.deps.staticEntries.find((staticEntry) => {
      if (staticEntry.profile === WAG_PROFILE && staticEntry.id === entry.id) return true;
      const pair: AssertionGrantEntryFields[] = [staticEntry, fields];
      return (assertionGrantsConfigProblem(pair) ?? wagEntryOverlap(pair)) !== undefined;
    });
  }

  /** Why `candidate` cannot stand next to the static entries and the other active entries of its record. */
  private conflictWithOthers(candidate: WagStoredEntry, record: WagRegistryRecord): string | undefined {
    if (this.staticWagEntries.some((entry) => entry.id === candidate.id))
      return `id '${candidate.id}' is a static entry`;
    const others = record.entries.filter((entry) => entry.id !== candidate.id && entry.status === 'active');
    const all: AssertionGrantEntryFields[] = [...this.deps.staticEntries, ...others.map(fieldsOf), fieldsOf(candidate)];
    return assertionGrantsConfigProblem(all) ?? wagEntryOverlap(all);
  }

  private refuseConflict(id: string, conflict: string): never {
    this.logger.warn(`WAG registry write of entry '${id}' refused: ${conflict}`);
    throw new RegistryValidationError();
  }

  /** Read, change and write an issuer's record by compare-and-set; a lost race re-runs `change` and its checks. */
  private async mutate<T>(
    issuer: string,
    change: (record: WagRegistryRecord) => Change<T> | Promise<Change<T>>,
    beforeFirstWrite?: (writeKey: string) => Promise<void>,
  ): Promise<T> {
    const key = wagRegistryIssuerKey(issuer);
    let confirmedKey: string | undefined;
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const raw = await this.deps.store.get(key);
      const opened = raw === null ? undefined : this.openForWrite(key, raw);
      const current = opened?.record ?? emptyRecord(issuer);
      const { record, result, audit, writeKey = issuer, confirmedWhateverTheVersion } = await change(current);
      if (attempt === 0 && beforeFirstWrite) {
        await beforeFirstWrite(writeKey);
        confirmedKey = writeKey;
      }
      if (confirmedKey !== undefined && !confirmedWhateverTheVersion && writeKey !== confirmedKey) {
        throw new RegistryConflictError(
          'The registry entry changed while the write was confirmed; try the write again',
        );
      }
      // Above the newest revision seen, so a record that went missing is never written below it
      const revision = Math.max(current.revision, this.newestRevisions.get(key) ?? 0) + 1;
      const next: WagRegistryRecord = { ...record, schemaVersion: WAG_REGISTRY_SCHEMA_VERSION, revision };
      const sealed = sealWagRegistryValue(key, next, this.deps.macKey);
      const written = raw === null ? await this.setIfAbsent(key, sealed) : await this.setIfEquals(key, raw, sealed);
      if (!written) continue;
      this.noteRevision(key, revision);
      if (opened?.sealedWithPreviousKey) await this.resealIdClaims(next.entries);
      // The next lookup reads the record again and compares it with the entries this instance held
      const cached = this.cache.get(issuer);
      if (cached) cached.checkedAt = Number.NEGATIVE_INFINITY;
      if (audit) this.emitAudit(audit);
      return result;
    }
    throw new RegistryConflictError('The registry record of this issuer kept changing; try the write again');
  }

  private async setIfEquals(key: string, expected: string, value: string): Promise<boolean> {
    const { store } = this.deps;
    if (!store.setIfEquals) throw new StorageNotSupportedError('setIfEquals', 'the token storage');
    return store.setIfEquals(key, expected, value);
  }

  private async setIfAbsent(key: string, value: string): Promise<boolean> {
    const { store } = this.deps;
    if (!store.setIfAbsent) throw new StorageNotSupportedError('setIfAbsent', 'the token storage');
    return store.setIfAbsent(key, value);
  }

  private openForWrite(key: string, raw: string): OpenedRecord {
    const opened = this.openStored(key, raw, 'writes to its issuer are refused');
    if (opened) return opened;
    throw new RegistryUnreadableError();
  }

  /**
   * Open a stored record with the current or a previous key, and refuse one with a lower revision than this instance
   * read or wrote; undefined, with an error log ending in `consequence`, when it is not used.
   */
  private openStored(key: string, raw: string, consequence: string): OpenedRecord | undefined {
    const opened = openWagRegistryRecord(key, raw, this.macKeys);
    if ('problem' in opened) {
      this.logger.error(`The WAG registry record ${key} was not used (${opened.problem}): ${consequence}`);
      return undefined;
    }
    const record = opened.value;
    const newest = this.newestRevisions.get(key) ?? 0;
    if (record.revision < newest) {
      this.logger.error(
        `The WAG registry record of issuer '${record.issuer}' was not used (rollback): it holds revision ` +
          `${record.revision}, below revision ${newest} this instance read or wrote; ${consequence}. Restart the ` +
          'instances after restoring or flushing the token storage',
      );
      return undefined;
    }
    this.noteRevision(key, record.revision);
    if (opened.sealedWithPreviousKey) this.warnPreviousKey(record.issuer);
    return { record, sealedWithPreviousKey: opened.sealedWithPreviousKey };
  }

  /** A stored record that passes its checks, sealed again when a previous key sealed it, with the value now stored. */
  private async readStored(
    key: string,
    raw: string,
    consequence: string,
  ): Promise<{ record: WagRegistryRecord; raw: string } | undefined> {
    const opened = this.openStored(key, raw, consequence);
    if (opened === undefined) return undefined;
    if (!opened.sealedWithPreviousKey) return { record: opened.record, raw };
    const resealed = await this.resealValue(key, raw);
    await this.resealIdClaims(opened.record.entries);
    return { record: opened.record, raw: resealed ?? raw };
  }

  /** The stored record of `issuer`, or undefined when it has none. */
  private async readRecord(issuer: string): Promise<WagRegistryRecord | undefined> {
    const key = wagRegistryIssuerKey(issuer);
    const raw = await this.deps.store.get(key);
    if (raw === null) return undefined;
    const read = await this.readStored(key, raw, 'its entries are unknown');
    if (read === undefined) throw new RegistryUnreadableError();
    return read.record;
  }

  private async readId(id: string): Promise<WagRegistryIdRecord | undefined> {
    const key = wagRegistryIdKey(id);
    const raw = await this.deps.store.get(key);
    if (raw === null) return undefined;
    const opened = openWagRegistryIdRecord(key, raw, this.macKeys);
    if ('problem' in opened) {
      this.logger.error(`A WAG registry id record was not used (${opened.problem})`);
      return undefined;
    }
    if (opened.sealedWithPreviousKey) await this.resealValue(key, raw);
    return opened.value;
  }

  /** Seal a value again with the current key, keeping its body and revision; a lost race or failed write keeps it. */
  private async resealValue(key: string, raw: string): Promise<string | undefined> {
    const resealed = resealWagRegistryValue(key, raw, this.deps.macKey);
    if (resealed === undefined) return undefined;
    try {
      return (await this.setIfEquals(key, raw, resealed)) ? resealed : undefined;
    } catch (error) {
      this.logger.warn(`A WAG registry value was not sealed again with the current secret: ${errorText(error)}`);
      return undefined;
    }
  }

  /** Read the id claims of these entries, which seals one found under a previous key again; a failure is logged. */
  private async resealIdClaims(entries: readonly WagStoredEntry[]): Promise<void> {
    try {
      for (const entry of entries) await this.readId(entry.id);
    } catch (error) {
      this.logger.warn(`The id claims of a WAG registry record were not sealed again: ${errorText(error)}`);
    }
  }

  private noteRevision(key: string, revision: number): void {
    if (revision > (this.newestRevisions.get(key) ?? 0)) this.newestRevisions.set(key, revision);
  }

  private olderThanSeen(key: string, revision: number | undefined): boolean {
    return revision !== undefined && revision < (this.newestRevisions.get(key) ?? 0);
  }

  /** A missing record reads as no entries; after this instance saw a revision of it, that is logged. */
  private noteMissing(key: string): void {
    const newest = this.newestRevisions.get(key);
    if (newest === undefined) return;
    this.logger.warn(
      `The WAG registry record ${key} is missing after this instance read or wrote revision ${newest}: its issuer ` +
        'has no stored entries until it is written again',
    );
  }

  private warnPreviousKey(issuer: string): void {
    if (this.previousKeyIssuers.has(issuer)) return;
    this.previousKeyIssuers.add(issuer);
    this.logger.warn(
      `The WAG registry record of issuer '${issuer}' was sealed with one of registry.previousSecrets; it is sealed ` +
        'again with JWT_SECRET',
    );
  }

  private async assertIdUnused(id: string): Promise<void> {
    if (this.deps.staticEntries.some((entry) => entry.id === id)) {
      throw new RegistryConflictError(`registry entry id '${id}' is taken`);
    }
    if (await this.deps.store.exists(`${WAG_ENTRY_BINDING_KEY_PREFIX}${id}`)) {
      throw new RegistryConflictError(`registry entry id '${id}' is taken`);
    }
  }

  /** Claim an id across issuers; a taken id, or one an entry had before its removal, is refused. */
  private async claimId(entry: WagRegistryEntryInput): Promise<IdClaim> {
    const key = wagRegistryIdKey(entry.id);
    const index: WagRegistryIdRecord = {
      schemaVersion: WAG_REGISTRY_SCHEMA_VERSION,
      id: entry.id,
      issuer: entry.issuer,
      removed: false,
      nonce: randomUUID(),
      claimedAt: this.now(),
    };
    const sealed = sealWagRegistryValue(key, index, this.deps.macKey);
    if (await this.setIfAbsent(key, sealed)) return { key, sealed, index };
    const existing = await this.readId(entry.id);
    if (existing?.removed) {
      throw new RegistryConflictError(`registry entry id '${entry.id}' was removed and cannot be used again`);
    }
    if ((await this.releaseAbandonedClaim(entry.id)) && (await this.setIfAbsent(key, sealed))) {
      return { key, sealed, index };
    }
    throw new RegistryConflictError(`registry entry id '${entry.id}' is taken`);
  }

  /** Restart a claim's grace right before the add writes, refused when another add took the id meanwhile. */
  private async renewClaim(claim: IdClaim): Promise<IdClaim> {
    const index = { ...claim.index, claimedAt: this.now() };
    const sealed = sealWagRegistryValue(claim.key, index, this.deps.macKey);
    if (await this.setIfEquals(claim.key, claim.sealed, sealed)) return { key: claim.key, sealed, index };
    throw new RegistryConflictError(`registry entry id '${index.id}' is taken`);
  }

  /** Drop the claim time once the entry is written, so the claim is never released as an interrupted add's. */
  private async settleWrittenClaim(claim: IdClaim): Promise<void> {
    try {
      await this.settle(claim.key, claim.sealed, claim.index);
    } catch (error) {
      this.logger.warn(`The id claim of WAG registry entry '${claim.index.id}' kept its time: ${errorText(error)}`);
    }
  }

  private async settle(key: string, raw: string, claim: WagRegistryIdRecord): Promise<boolean> {
    const { claimedAt: _claimedAt, ...settled } = claim;
    return this.setIfEquals(key, raw, sealWagRegistryValue(key, settled, this.deps.macKey));
  }

  /** The issuer of a stored entry, its id claim settled first so no add takes the id while the entry is removed. */
  private async settledIssuerOf(id: string): Promise<string> {
    const key = wagRegistryIdKey(id);
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const raw = await this.deps.store.get(key);
      const claim = raw === null ? undefined : this.openIdClaim(key, raw);
      if (raw === null || !claim || claim.removed) throw new RegistryConflictError(`no registry entry '${id}'`);
      if (claim.claimedAt === undefined) return claim.issuer;
      // A claim whose entry is not written yet belongs to an add still in progress
      const record = await this.readRecord(claim.issuer);
      if (!record?.entries.some((entry) => entry.id === id))
        throw new RegistryConflictError(`no registry entry '${id}'`);
      if (await this.settle(key, raw, claim)) return claim.issuer;
    }
    throw new RegistryConflictError(`The id claim of registry entry '${id}' kept changing; try the write again`);
  }

  private openIdClaim(key: string, raw: string): WagRegistryIdRecord | undefined {
    const opened = openWagRegistryIdRecord(key, raw, this.macKeys);
    return 'problem' in opened ? undefined : opened.value;
  }

  /** Release an id claim older than its grace that an add left with no entry on its issuer; a settled one never. */
  private async releaseAbandonedClaim(id: string): Promise<boolean> {
    const key = wagRegistryIdKey(id);
    const raw = await this.deps.store.get(key);
    if (raw === null) return true;
    const opened = openWagRegistryIdRecord(key, raw, this.macKeys);
    if ('problem' in opened) return false;
    const claim = opened.value;
    if (claim.removed || claim.claimedAt === undefined) return false;
    if (this.now() - claim.claimedAt < WAG_REGISTRY_ID_CLAIM_GRACE_MS) return false;

    const issuerKey = wagRegistryIssuerKey(claim.issuer);
    const issuerRaw = await this.deps.store.get(issuerKey);
    const issuerRecord = issuerRaw === null ? undefined : this.openStored(issuerKey, issuerRaw, 'the id claim is kept');
    if (issuerRaw !== null && !issuerRecord) return false;
    if (issuerRecord?.record.entries.some((stored) => stored.id === id)) return false;

    const released = (await this.deps.store.deleteIfEquals?.(key, raw)) ?? false;
    if (released) this.logger.warn(`Released the id claim of '${id}' that an interrupted add left without an entry`);
    return released;
  }

  /** Give back an id claim a refused add made; only the claim it wrote is deleted. */
  private async releaseId(claim: IdClaim): Promise<void> {
    try {
      await this.deps.store.deleteIfEquals?.(claim.key, claim.sealed);
    } catch (error) {
      this.logger.warn(`The id claim of a refused WAG registry entry was kept: ${errorText(error)}`);
    }
  }

  /** Tombstone the id over the removed entry's own claim, never over a claim another issuer holds. */
  private async tombstone(id: string, issuer: string): Promise<void> {
    const key = wagRegistryIdKey(id);
    const index: WagRegistryIdRecord = {
      schemaVersion: WAG_REGISTRY_SCHEMA_VERSION,
      id,
      issuer,
      removed: true,
      nonce: randomUUID(),
    };
    const sealed = sealWagRegistryValue(key, index, this.deps.macKey);
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const raw = await this.deps.store.get(key);
      if (raw === null) {
        if (await this.setIfAbsent(key, sealed)) return;
        continue;
      }
      const claim = this.openIdClaim(key, raw);
      if (claim?.removed) return;
      if (claim?.issuer !== issuer) {
        this.logger.error(`The id of removed WAG registry entry '${id}' was not tombstoned: another claim holds it`);
        return;
      }
      if (await this.setIfEquals(key, raw, sealed)) return;
    }
    this.logger.error(`The id of removed WAG registry entry '${id}' was not tombstoned: its claim kept changing`);
  }

  /** The issuer of a stored entry; a removed or unknown id is answered as unknown. */
  private async issuerOf(id: string): Promise<string> {
    const index = await this.readId(id);
    if (!index || index.removed) throw new RegistryConflictError(`no registry entry '${id}'`);
    return index.issuer;
  }

  private entryForWrite(actor: WagRegistryActor, record: WagRegistryRecord, id: string): WagStoredEntry {
    const entry = record.entries.find((candidate) => candidate.id === id);
    if (!entry || !this.visibleTo(actor, entry)) throw new RegistryConflictError(`no registry entry '${id}'`);
    return entry;
  }

  private visibleTo(actor: WagRegistryActor, entry: WagStoredEntry): boolean {
    if (actor.registryAdmin) return true;
    const tenants = entry.tenant === undefined ? Object.values(entry.audTenants ?? {}) : [entry.tenant];
    return actor.tenant !== undefined && tenants.length > 0 && tenants.every((tenant) => tenant === actor.tenant);
  }

  private assertPerson(actor: WagRegistryActor): void {
    if (actor.kind !== 'person' || actor.sub === '') {
      throw new RegistryForbiddenError('Only a person who signed in uses the WAG registry');
    }
  }

  private assertWriter(actor: WagRegistryActor): void {
    this.assertPerson(actor);
    if (!actor.registryAdmin && actor.tenant === undefined) {
      throw new RegistryForbiddenError(
        'Only a registry administrator, or a person with a tenant, writes registry entries',
      );
    }
    if (!actor.confirm) throw new RegistryForbiddenError('A registry write needs the person to confirm it');
  }

  private async confirm(actor: WagRegistryActor, prompt: string, writeKey: string): Promise<void> {
    const confirmed = await actor.confirm?.(prompt, writeKey);
    if (confirmed !== true) throw new RegistryForbiddenError('The person did not confirm the registry write');
  }

  private async limitsFor(actor: WagRegistryActor, entry: WagRegistryEntryInput): Promise<WagRegistryWriteLimits> {
    const [first, ...others] = await Promise.all(
      wagRegistryScopeTenants(entry, actor).map(
        async (tenant) => (await this.scopesGivenFor(tenant)) ?? this.deps.allowedScopes,
      ),
    );
    return {
      tenantScopes:
        first === undefined || others.includes(undefined) ? undefined : intersectWagScopes(first, ...others),
      maxAccessTokenTtlSeconds: this.deps.maxAccessTokenTtlSeconds,
      tenantsAllowed: this.deps.tenantsAllowed !== false,
      ...(this.deps.tenantReadsBack !== undefined && { tenantReadsBack: this.deps.tenantReadsBack }),
      ...(this.deps.production !== undefined && { production: this.deps.production }),
    };
  }

  /**
   * The scopes a token of a stored entry may carry in its tenant, read for each token: those the writes are held to.
   * The token endpoint applies `allowedScopes`, patterns included, to every token itself.
   */
  private tokenScopes(): WagRegistryScopesFor | undefined {
    if (this.deps.allowedScopes === undefined) return async (tenant) => (await this.scopesGivenFor(tenant)) ?? [];
    return this.deps.options.scopesFor && ((tenant) => this.scopesGivenFor(tenant));
  }

  /** What `registry.scopesFor` returns for a tenant. Another answer than its type names stops a write and a token. */
  private async scopesGivenFor(tenant: string | undefined): Promise<readonly string[] | undefined> {
    const scopes: unknown = await this.deps.options.scopesFor?.(tenant);
    if (scopes === undefined || isStringArray(scopes)) return scopes;
    throw new TypeError('registry.scopesFor must return string[] or undefined');
  }

  private newEntry(entry: WagRegistryEntryInput, actor: WagRegistryActor, activationValue?: string): WagStoredEntry {
    const time = this.isoNow();
    return {
      ...entry,
      profile: 'wag',
      status: activationValue === undefined ? 'active' : 'pending',
      version: 1,
      createdBy: { sub: actor.sub, ...(actor.tenant !== undefined && { tenant: actor.tenant }) },
      createdAt: time,
      updatedAt: time,
      ...(activationValue !== undefined && { activationSha256: sha256Base64url(activationValue) }),
    };
  }

  private grantEntryOf(stored: WagStoredEntry): WagGrantEntry {
    const policy = wagStoredEntryPolicy(stored, this.deps.options.policy, this.tokenScopes());
    const entry: WagGrantEntry = {
      profile: 'wag',
      ...grantFieldsOf(inputFieldsOf(stored)),
      version: stored.version,
      ...(policy !== undefined && { policy }),
    };
    this.storedOf.set(entry, stored);
    return entry;
  }

  private remember(issuer: string, next: CachedIssuer, previous: readonly WagGrantEntry[]): void {
    this.cache.delete(issuer);
    this.cache.set(issuer, next);
    if (this.cache.size > MAX_CACHED_ISSUERS) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    const kept = new Set(next.entries.filter((entry) => this.statusOf(entry) !== 'disabled').map(versionKey));
    const changed = previous.filter((entry) => !kept.has(versionKey(entry))).map((entry) => entry.id);
    if (changed.length === 0) return;
    for (const listener of this.changeListeners) listener(changed);
  }

  /** Emit the audit record of a committed write; a failing sink is logged, since the write stands. */
  private emitAudit(audit: Omit<WagRegistryAuditRecord, 'time'>): void {
    const record: WagRegistryAuditRecord = { ...audit, time: this.isoNow() };
    if (!this.deps.audit) {
      this.logger.info(`WAG registry write ${JSON.stringify(record)}`);
      return;
    }
    try {
      this.deps.audit(record);
    } catch (error) {
      this.logger.error(`The audit record of a committed WAG registry write was not written: ${errorText(error)}`);
    }
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }
}

function entriesOf(cached: CachedIssuer): readonly WagGrantEntry[] {
  if (cached.unreadable) throw new RegistryUnreadableError();
  return cached.entries;
}

function emptyRecord(issuer: string): WagRegistryRecord {
  return { schemaVersion: WAG_REGISTRY_SCHEMA_VERSION, issuer, revision: 0, entries: [] };
}

function withEntry(record: WagRegistryRecord, entry: WagStoredEntry): WagRegistryRecord {
  const entries = record.entries.filter((existing) => existing.id !== entry.id);
  return { ...record, entries: [...entries, entry].sort(byId) };
}

function fieldsOf(entry: WagStoredEntry): AssertionGrantEntryFields {
  return { profile: WAG_PROFILE, ...grantFieldsOf(inputFieldsOf(entry)) };
}

/** The fields the registry manages, which a patch never sets. */
function managedFieldsOf(
  entry: WagStoredEntry,
): Omit<WagStoredEntry, Exclude<keyof WagRegistryEntryInput, 'id' | 'issuer'>> {
  const { profile, status, version, createdBy, createdAt, updatedAt, activationSha256, requiresActivationAudTenant } =
    entry;
  return {
    id: entry.id,
    issuer: entry.issuer,
    profile,
    status,
    version,
    createdBy,
    createdAt,
    updatedAt,
    ...(activationSha256 !== undefined && { activationSha256 }),
    ...(requiresActivationAudTenant !== undefined && { requiresActivationAudTenant }),
  };
}

function auditOf(
  action: WagRegistryAction,
  actor: string,
  before: WagStoredEntry | null,
  after: WagStoredEntry | null,
  requestId?: string,
  tenant?: string,
): Omit<WagRegistryAuditRecord, 'time'> {
  const entry = (after ?? before)?.id ?? '';
  const entryTenant = tenant ?? (after ?? before)?.tenant;
  return {
    actor,
    ...(entryTenant !== undefined && { tenant: entryTenant }),
    action,
    entry,
    before,
    after,
    ...(requestId !== undefined && { requestId }),
  };
}

/** The key of one write a person confirms: its action, entry id, and the version or content it commits. */
function writeKeyOf(action: WagRegistryAction, id: string, subject: unknown): string {
  return sha256Base64url(canonicalJson([action, id, subject]));
}

function versionKey(entry: WagGrantEntry): string {
  return `${entry.id}@${entry.version ?? 0}`;
}

function byId(left: { id: string }, right: { id: string }): number {
  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

function encodeCursor(id: string): string {
  return base64urlEncode(new TextEncoder().encode(id));
}

function decodeCursor(cursor: string): string {
  try {
    return new TextDecoder().decode(base64urlDecode(cursor));
  } catch {
    throw new RegistryValidationError(['cursor is not one list returned']);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
