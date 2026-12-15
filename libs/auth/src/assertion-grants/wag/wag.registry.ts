import {
  base64urlDecode,
  base64urlEncode,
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
import { RegistryConflictError, RegistryForbiddenError, RegistryValidationError } from './wag.registry.errors';
import {
  openWagRegistryIdRecord,
  openWagRegistryRecord,
  sealWagRegistryValue,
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
  wagRegistryAddInput,
  wagRegistryPatchedInput,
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

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

/**
 * What a registry reads and writes, and the server rules a write is checked against.
 * @experimental
 */
export interface WagRegistryDeps {
  /** The token storage; it must offer `setIfEquals` and `setIfAbsent`. */
  store: StorageAdapter;
  /** The record MAC key ({@link wagRegistryMacKey}). */
  macKey: Uint8Array;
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
}

interface CachedIssuer {
  raw: string | null;
  checkedAt: number;
  entries: WagGrantEntry[];
}

interface Change<T> {
  record: WagRegistryRecord;
  result: T;
  audit?: Omit<WagRegistryAuditRecord, 'time'>;
}

/**
 * The `wag` entries kept in the token storage: one sealed record per issuer, written by compare-and-set, read through
 * {@link entriesFor} on every token request, and written by person callers with confirmation and one audit record.
 * @experimental
 */
export class WagRegistry {
  private readonly cache = new Map<string, CachedIssuer>();
  private readonly storedOf = new WeakMap<WagGrantEntry, WagStoredEntry>();
  private readonly changeListeners: Array<(entryIds: readonly string[]) => void> = [];
  private readonly staticWagEntries: readonly WagGrantEntry[];
  private readonly logger: AuthLogger;
  private readonly now: () => number;

  constructor(private readonly deps: WagRegistryDeps) {
    this.logger = deps.logger ?? noopAuthLogger;
    this.now = deps.now ?? Date.now;
    this.staticWagEntries = deps.staticEntries.filter((entry): entry is WagGrantEntry => entry.profile === WAG_PROFILE);
  }

  // Lookup, per token request and per session verification

  /** The stored entries on `issuer`, of any status, read again once `maxStalenessSeconds` passed. */
  async entriesFor(issuer: string): Promise<readonly WagGrantEntry[]> {
    const cached = this.cache.get(issuer);
    const staleAfterMs = (this.deps.options.maxStalenessSeconds ?? 0) * 1000;
    if (cached && staleAfterMs > 0 && this.now() - cached.checkedAt < staleAfterMs) return cached.entries;
    const key = wagRegistryIssuerKey(issuer);
    const raw = await this.deps.store.get(key);
    if (cached && cached.raw === raw) {
      cached.checkedAt = this.now();
      return cached.entries;
    }
    const entries = raw === null ? [] : this.readableEntries(key, raw).map((stored) => this.grantEntryOf(stored));
    this.remember(issuer, { raw, checkedAt: this.now(), entries }, cached?.entries ?? []);
    return entries;
  }

  /** Whether an entry issues tokens; a static entry always does. */
  statusOf(entry: WagGrantEntry): WagEntryStatus {
    return this.storedOf.get(entry)?.status ?? 'active';
  }

  /** The `aud_tenant` rule of a stored entry that has an activation value. */
  activationOf(entry: WagGrantEntry): WagActivationRule | undefined {
    const stored = this.storedOf.get(entry);
    if (stored?.activationSha256 === undefined) return undefined;
    return { sha256: stored.activationSha256, required: stored.requiresActivationAudTenant === true };
  }

  /**
   * Activate a pending entry for a grant that passed every check and carried its activation value, after the overlap
   * checks against active and static entries; false (and an error log) when they fail.
   */
  async activate(entry: WagGrantEntry, grantSubject: string, requestId?: string): Promise<boolean> {
    const stored = this.storedOf.get(entry);
    if (stored?.status !== 'pending') return false;
    try {
      return await this.mutate(stored.issuer, (record) => {
        const current = record.entries.find((candidate) => candidate.id === stored.id);
        if (current?.status !== 'pending' || current.activationSha256 !== stored.activationSha256) {
          throw new RegistryConflictError(`registry entry '${stored.id}' is no longer pending`);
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
      this.logger.error(
        `WAG registry entry '${stored.id}' stays pending: a grant carried its activation value, but ${errorText(error)}`,
      );
      return false;
    }
  }

  /** Whether a token issued for `entryId` on `issuer` is still good: a static entry, or an active stored one. */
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
    const checked = wagRegistryAddInput(input, actor, await this.limitsFor(actor, inputTenant(input, actor)));
    if ('problems' in checked) throw new RegistryValidationError(checked.problems);
    const { entry } = checked;
    await this.assertIdUnused(entry.id);
    const claim = await this.claimId(entry);
    const activationValue = actor.registryAdmin ? undefined : base64urlEncode(randomBytes(ACTIVATION_VALUE_BYTES));
    try {
      const stored = await this.mutate(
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
          };
        },
        () =>
          this.confirm(actor, `Add the workload identity provider '${entry.issuer}' as registry entry '${entry.id}'?`),
      );
      return { entry: stored, ...(activationValue !== undefined && { activationValue }) };
    } catch (error) {
      await this.releaseId(claim);
      throw error;
    }
  }

  /** Change the mutable fields of an entry; `id`, `issuer`, `match` and `tenant` never change. */
  async update(actor: WagRegistryActor, id: string, patch: unknown): Promise<WagStoredEntry> {
    this.assertWriter(actor);
    const issuer = await this.issuerOf(id);
    const firstRead = await this.writableEntry(actor, issuer, id);
    const limits = await this.limitsFor(actor, firstRead.tenant);
    return this.mutate(
      issuer,
      (record) => {
        const current = this.entryForWrite(actor, record, id);
        const checked = wagRegistryPatchedInput(current, patch, actor, limits);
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
        };
      },
      () => this.confirm(actor, `Change registry entry '${id}'?`),
    );
  }

  /** Make a pending or disabled entry active; registry admins only. */
  async approve(actor: WagRegistryActor, id: string): Promise<WagStoredEntry> {
    this.assertWriter(actor);
    if (!actor.registryAdmin) throw new RegistryForbiddenError('Only a registry administrator approves an entry');
    const issuer = await this.issuerOf(id);
    return this.mutate(
      issuer,
      (record) => {
        const current = this.entryForWrite(actor, record, id);
        if (current.status === 'active') throw new RegistryConflictError(`registry entry '${id}' is already active`);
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
        };
      },
      () => this.confirm(actor, `Approve registry entry '${id}', so it issues tokens?`),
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
        };
      },
      () => this.confirm(actor, `Disable registry entry '${id}'? Its tokens stop working.`),
    );
  }

  /** Remove an entry and tombstone its id, which is never used again. */
  async remove(actor: WagRegistryActor, id: string): Promise<void> {
    this.assertWriter(actor);
    const issuer = await this.issuerOf(id);
    await this.mutate(
      issuer,
      (record) => {
        const current = this.entryForWrite(actor, record, id);
        return {
          record: { ...record, entries: record.entries.filter((entry) => entry.id !== id) },
          result: undefined,
          audit: auditOf('remove', actor.sub, current, null, actor.requestId, actor.tenant),
        };
      },
      () => this.confirm(actor, `Remove registry entry '${id}'? Its id cannot be used again.`),
    );
    await this.tombstone(id, issuer);
  }

  /** The entry with `id`, when the caller may see it: a registry admin any, a tenant admin their tenant's. */
  async get(actor: WagRegistryActor, id: string): Promise<WagStoredEntry | undefined> {
    this.assertPerson(actor);
    const index = await this.readId(id);
    if (!index || index.removed) return undefined;
    const record = await this.readRecord(index.issuer);
    const entry = record?.entries.find((candidate) => candidate.id === id);
    return entry && this.visibleTo(actor, entry) ? entry : undefined;
  }

  /** The entries the caller may see, by id, `limit` (default 50, max 200) at a time. */
  async list(actor: WagRegistryActor, options: { cursor?: string; limit?: number } = {}): Promise<WagRegistryPage> {
    this.assertPerson(actor);
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_PAGE_SIZE), 1), MAX_PAGE_SIZE);
    const after = options.cursor === undefined ? undefined : decodeCursor(options.cursor);
    const keys = await this.deps.store.keys(`${WAG_REGISTRY_ISSUER_KEY_PREFIX}*`);
    const visible: WagStoredEntry[] = [];
    for (const key of keys) {
      const raw = await this.deps.store.get(key);
      if (raw === null) continue;
      visible.push(...this.readableEntries(key, raw).filter((entry) => this.visibleTo(actor, entry)));
    }
    const sorted = visible.filter((entry) => after === undefined || entry.id > after).sort(byId);
    const page = sorted.slice(0, limit);
    const last = page[page.length - 1];
    return { entries: page, ...(sorted.length > limit && last && { cursor: encodeCursor(last.id) }) };
  }

  // Startup

  /** Disable every stored entry that overlaps a static one, with an error log naming both; returns their ids. */
  async disableOverlapsWithStatic(): Promise<string[]> {
    const disabled: string[] = [];
    const keys = await this.deps.store.keys(`${WAG_REGISTRY_ISSUER_KEY_PREFIX}*`);
    for (const key of keys) {
      const raw = await this.deps.store.get(key);
      if (raw === null) continue;
      const overlapping = this.readableEntries(key, raw).filter(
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

  // Internals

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
    change: (record: WagRegistryRecord) => Change<T>,
    beforeFirstWrite?: () => Promise<void>,
  ): Promise<T> {
    const key = wagRegistryIssuerKey(issuer);
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
      const raw = await this.deps.store.get(key);
      const current = raw === null ? emptyRecord(issuer) : this.openForWrite(key, raw);
      const { record, result, audit } = change(current);
      if (attempt === 0 && beforeFirstWrite) await beforeFirstWrite();
      const next: WagRegistryRecord = {
        ...record,
        schemaVersion: WAG_REGISTRY_SCHEMA_VERSION,
        revision: current.revision + 1,
      };
      const sealed = sealWagRegistryValue(key, next, this.deps.macKey);
      const written = raw === null ? await this.setIfAbsent(key, sealed) : await this.setIfEquals(key, raw, sealed);
      if (!written) continue;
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

  private openForWrite(key: string, raw: string): WagRegistryRecord {
    const opened = openWagRegistryRecord(key, raw, this.deps.macKey);
    if ('value' in opened) return opened.value;
    this.logger.error(`A WAG registry record was not used (${opened.problem}); writes to its issuer are refused`);
    throw new RegistryConflictError('The registry record of this issuer cannot be read; see the server log');
  }

  /** The entries of a stored record that passes its checks; a record that fails them is ignored and logged. */
  private readableEntries(key: string, raw: string): WagStoredEntry[] {
    const opened = openWagRegistryRecord(key, raw, this.deps.macKey);
    if ('value' in opened) return opened.value.entries;
    this.logger.error(`A WAG registry record was not used (${opened.problem}): its entries are ignored`);
    return [];
  }

  private async readRecord(issuer: string): Promise<WagRegistryRecord | undefined> {
    const key = wagRegistryIssuerKey(issuer);
    const raw = await this.deps.store.get(key);
    if (raw === null) return undefined;
    const opened = openWagRegistryRecord(key, raw, this.deps.macKey);
    if ('value' in opened) return opened.value;
    this.logger.error(`A WAG registry record was not used (${opened.problem}): its entries are ignored`);
    return undefined;
  }

  private async readId(id: string): Promise<WagRegistryIdRecord | undefined> {
    const key = wagRegistryIdKey(id);
    const raw = await this.deps.store.get(key);
    if (raw === null) return undefined;
    const opened = openWagRegistryIdRecord(key, raw, this.deps.macKey);
    if ('value' in opened) return opened.value;
    this.logger.error(`A WAG registry id record was not used (${opened.problem})`);
    return undefined;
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
  private async claimId(entry: WagRegistryEntryInput): Promise<{ key: string; sealed: string }> {
    const key = wagRegistryIdKey(entry.id);
    const index: WagRegistryIdRecord = {
      schemaVersion: WAG_REGISTRY_SCHEMA_VERSION,
      id: entry.id,
      issuer: entry.issuer,
      removed: false,
      nonce: randomUUID(),
    };
    const sealed = sealWagRegistryValue(key, index, this.deps.macKey);
    if (await this.setIfAbsent(key, sealed)) return { key, sealed };
    const existing = await this.readId(entry.id);
    if (existing?.removed) {
      throw new RegistryConflictError(`registry entry id '${entry.id}' was removed and cannot be used again`);
    }
    throw new RegistryConflictError(`registry entry id '${entry.id}' is taken`);
  }

  /** Give back an id claim a refused add made; only the claim it wrote is deleted. */
  private async releaseId(claim: { key: string; sealed: string }): Promise<void> {
    try {
      await this.deps.store.deleteIfEquals?.(claim.key, claim.sealed);
    } catch (error) {
      this.logger.warn(`The id claim of a refused WAG registry entry was kept: ${errorText(error)}`);
    }
  }

  private async tombstone(id: string, issuer: string): Promise<void> {
    const key = wagRegistryIdKey(id);
    const index: WagRegistryIdRecord = {
      schemaVersion: WAG_REGISTRY_SCHEMA_VERSION,
      id,
      issuer,
      removed: true,
      nonce: randomUUID(),
    };
    await this.deps.store.set(key, sealWagRegistryValue(key, index, this.deps.macKey));
  }

  /** The issuer of a stored entry; a removed or unknown id is answered as unknown. */
  private async issuerOf(id: string): Promise<string> {
    const index = await this.readId(id);
    if (!index || index.removed) throw new RegistryConflictError(`no registry entry '${id}'`);
    return index.issuer;
  }

  private async writableEntry(actor: WagRegistryActor, issuer: string, id: string): Promise<WagStoredEntry> {
    const record = await this.readRecord(issuer);
    return this.entryForWrite(actor, record ?? emptyRecord(issuer), id);
  }

  private entryForWrite(actor: WagRegistryActor, record: WagRegistryRecord, id: string): WagStoredEntry {
    const entry = record.entries.find((candidate) => candidate.id === id);
    if (!entry || !this.visibleTo(actor, entry)) throw new RegistryConflictError(`no registry entry '${id}'`);
    return entry;
  }

  private visibleTo(actor: WagRegistryActor, entry: WagStoredEntry): boolean {
    return actor.registryAdmin || (actor.tenant !== undefined && entry.tenant === actor.tenant);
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

  private async confirm(actor: WagRegistryActor, prompt: string): Promise<void> {
    const confirmed = await actor.confirm?.(prompt);
    if (confirmed !== true) throw new RegistryForbiddenError('The person did not confirm the registry write');
  }

  private async limitsFor(actor: WagRegistryActor, tenant: string | undefined): Promise<WagRegistryWriteLimits> {
    const { scopesFor } = this.deps.options;
    const fromRegistry = scopesFor ? await scopesFor(tenant) : undefined;
    return {
      tenantScopes: fromRegistry ?? this.deps.allowedScopes,
      maxAccessTokenTtlSeconds: this.deps.maxAccessTokenTtlSeconds,
      tenantsAllowed: this.deps.tenantsAllowed !== false,
      ...(this.deps.production !== undefined && { production: this.deps.production }),
    };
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
    const policy = wagStoredEntryPolicy(stored, this.deps.options.policy);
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

  private emitAudit(audit: Omit<WagRegistryAuditRecord, 'time'>): void {
    const record: WagRegistryAuditRecord = { ...audit, time: this.isoNow() };
    if (this.deps.audit) this.deps.audit(record);
    else this.logger.info(`WAG registry write ${JSON.stringify(record)}`);
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }
}

/** The tenant an `add` input is for: its own, else the caller's. */
function inputTenant(input: unknown, actor: WagRegistryActor): string | undefined {
  const given = (input as { tenant?: unknown } | null)?.tenant;
  return typeof given === 'string' ? given : actor.tenant;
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
