import { bytesToHex, hkdfSha256, hmacSha256, randomBytes, secretFromEnv } from '@frontmcp/utils';

import type { ListChangedKind } from '../common/interfaces/flow.interface';
import {
  isEnabledSource,
  type EnabledEntryKind,
  type EnabledEntryRef,
  type EnabledOption,
  type EnabledResolver,
  type EnabledSource,
} from '../common/metadata/enabled.metadata';
import { STATELESS_SESSION_ID } from '../transport/transport.types';
import type { EntrySwitches, SwitchedEntry } from './entry-enabled';
import { announcesListChangeNow } from './list-change-batch';

/** The `_meta` key of a list result that carries the hash of what the list shows. */
export const SURFACE_META_KEY = 'frontmcp/surface';

const LIST_KINDS: readonly ListChangedKind[] = ['tools', 'resources', 'prompts'];

/** How many of the tool lists a session was given are remembered for it, latest last. */
const LISTS_REMEMBERED_PER_SESSION = 8;

/** An entry of a list, as the server's `enabled` resolver is told of it. */
export interface SurfaceEntry extends SwitchedEntry {
  readonly name?: string;
  readonly fullName?: string;
  readonly uri?: string;
  readonly uriTemplate?: string;
  readonly isTemplate?: boolean;
  readonly owner?: { readonly kind: string; readonly id: string };
}

interface SurfaceRegistry {
  listAllInstances(): readonly SurfaceEntry[];
  subscribe(options: { immediate?: boolean }, listener: () => void): () => void;
  notifyListChanged(): void;
}

/** What the live surface needs from its scope. */
export interface LiveSurfaceScope {
  readonly tools: SurfaceRegistry;
  readonly resources: SurfaceRegistry;
  readonly prompts: SurfaceRegistry;
  readonly notifications: {
    sendNotificationToSession(sessionId: string, method: 'notifications/tools/list_changed'): void;
    getRegisteredServer(sessionId: string): unknown;
  };
  readonly logger: { warn(message: string): void };
  /** The server's options; its `enabled` maps entries to their switch. */
  readonly metadata?: { readonly enabled?: EnabledResolver };
}

export interface LiveSurfaceOptions {
  /** How long changes are gathered into one `list_changed` per kind. Defaults to 100 ms. */
  windowMs?: number;
  /** How many sessions' last tool listing are remembered. Defaults to 10 000. */
  maxSessions?: number;
  /** How many distinct tool lists' names are remembered, shared by the sessions listed them. Defaults to 256. */
  maxLists?: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether `value` is something `enabled` takes: a boolean or an {@link EnabledSource}. */
function isEnabledOption(value: unknown): value is EnabledOption {
  return typeof value === 'boolean' || isEnabledSource(value);
}

/** The kind the server's `enabled` resolver is told for an entry of the `kind` list. */
function entryKindOf(kind: ListChangedKind, entry: SurfaceEntry): EnabledEntryKind {
  if (kind === 'tools') return 'tool';
  if (kind === 'prompts') return 'prompt';
  return entry.isTemplate ? 'resourceTemplate' : 'resource';
}

/** The entry as the server's `enabled` resolver sees it. */
function entryRefOf(kind: ListChangedKind, entry: SurfaceEntry): EnabledEntryRef {
  const name = entry.name ?? '';
  return {
    kind: entryKindOf(kind, entry),
    name,
    fullName: entry.fullName ?? name,
    ...(entry.uri !== undefined ? { uri: entry.uri } : {}),
    ...(entry.uriTemplate !== undefined ? { uriTemplate: entry.uriTemplate } : {}),
    ...(entry.owner ? { owner: { kind: entry.owner.kind, id: entry.owner.id } } : {}),
    metadata: entry.metadata as Readonly<Record<string, unknown>>,
  };
}

const encoder = new TextEncoder();
const SURFACE_KEY_SALT = encoder.encode('frontmcp/surface-hash/v1');

/** The key of a process without `MCP_SESSION_SECRET`, made when it hashes its first list. */
let processKey: Uint8Array | undefined;

/** The key of the surface hashes: one for every instance with the same `MCP_SESSION_SECRET`, else the process's own. */
function surfaceKey(): Uint8Array {
  const secret = secretFromEnv('MCP_SESSION_SECRET');
  if (!secret) return (processKey ??= randomBytes(32));
  return hkdfSha256(encoder.encode(secret), SURFACE_KEY_SALT, new Uint8Array(), 32);
}

/**
 * A short hash of the names a list shows, in any order. It is keyed, so only the server makes one: a client gets the
 * hash of the lists it is given. Instances with the same `MCP_SESSION_SECRET` give a list the same hash; without one,
 * each process gives its own.
 */
export function surfaceHash(names: readonly string[]): string {
  const list = encoder.encode([...names].sort().join('\n'));
  return bytesToHex(hmacSha256(surfaceKey(), list)).slice(0, 16);
}

/**
 * The part of a scope's lists that changes while sessions are live: it follows the `enabled` sources of the
 * scope's entries and announces a change as one `list_changed` per kind per window, to every connected session.
 * It also remembers, per session, which version of the tool list the session last listed, so a call made against
 * an older list can be answered `STALE_TOOL_LIST`.
 */
export class LiveSurface {
  private readonly windowMs: number;
  private readonly maxSessions: number;
  private readonly sources = new Map<ListChangedKind, Map<EnabledSource, () => void>>();
  private readonly pending = new Map<ListChangedKind, ReturnType<typeof setTimeout>>();
  private readonly stops: Array<() => void> = [];
  /** The tool list's version: it moves on with every change of the tool registry. */
  private toolsVersion = 0;
  /** The tool list version each session last listed, least recently listed first. */
  private readonly listedVersions = new Map<string, number>();
  /** The surface hashes of the tool lists each session was given, latest last. */
  private readonly listedHashes = new Map<string, string[]>();
  /**
   * The names of each tool list sessions were listed, by surface hash, least recently listed first. Sessions shown
   * the same list share one set, so remembering what each session saw costs one hash per session.
   */
  private readonly listedNames = new Map<string, ReadonlySet<string>>();
  private readonly maxLists: number;
  /** What the server's `enabled` answered for each entry, asked once per entry. */
  private readonly serverSwitches = new WeakMap<object, EnabledOption | undefined>();
  private running = false;

  constructor(
    private readonly scope: LiveSurfaceScope,
    options: LiveSurfaceOptions = {},
  ) {
    this.windowMs = options.windowMs ?? 100;
    this.maxSessions = options.maxSessions ?? 10_000;
    this.maxLists = options.maxLists ?? 256;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    for (const kind of LIST_KINDS) {
      this.followSources(kind);
      this.stops.push(this.registryOf(kind).subscribe({ immediate: false }, () => this.followSources(kind)));
    }
    this.stops.push(
      this.scope.tools.subscribe({ immediate: false }, () => {
        if (announcesListChangeNow(this.scope, 'tools')) this.toolsVersion++;
      }),
    );
  }

  stop(): void {
    this.running = false;
    for (const stop of this.stops.splice(0)) stop();
    for (const watched of this.sources.values()) for (const unsubscribe of watched.values()) unsubscribe();
    this.sources.clear();
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }

  /** Tell every connected session that the `kind` list changed, once per window. */
  listChanged(kind: ListChangedKind): void {
    if (!this.running || this.pending.has(kind)) return;
    const timer = setTimeout(() => {
      this.pending.delete(kind);
      try {
        this.registryOf(kind).notifyListChanged();
      } catch (error) {
        this.scope.logger.warn(`The ${kind} list change could not be announced: ${messageOf(error)}`);
      }
    }, this.windowMs);
    timer.unref?.();
    this.pending.set(kind, timer);
  }

  /**
   * The switches of an entry of the `kind` list: its own `enabled`, then the one the server's `enabled` maps it to.
   * The server's is asked once per entry; one that throws or answers something `enabled` does not take is off.
   */
  enabledOf(kind: ListChangedKind, entry: SurfaceEntry): EntrySwitches {
    const own = entry.metadata.enabled;
    const resolver = this.scope.metadata?.enabled;
    if (!resolver) return own;
    if (!this.serverSwitches.has(entry)) {
      this.serverSwitches.set(entry, this.resolveServerSwitch(resolver, kind, entry));
    }
    const server = this.serverSwitches.get(entry);
    return server === undefined ? own : [own, server];
  }

  /** Remember that `sessionId`, when connected here, was just listed the tools `names`; returns their surface hash. */
  recordToolList(sessionId: string | undefined, names: readonly string[]): string {
    const hash = surfaceHash(names);
    this.listedNames.delete(hash);
    this.listedNames.set(hash, new Set(names));
    if (this.listedNames.size > this.maxLists) {
      const [leastRecent] = this.listedNames.keys();
      this.listedNames.delete(leastRecent);
    }
    if (this.isConnectedSession(sessionId)) {
      this.listedVersions.delete(sessionId);
      this.listedVersions.set(sessionId, this.toolsVersion);
      const given = (this.listedHashes.get(sessionId) ?? []).filter((givenHash) => givenHash !== hash);
      this.listedHashes.set(sessionId, [...given, hash].slice(-LISTS_REMEMBERED_PER_SESSION));
      if (this.listedVersions.size > this.maxSessions) {
        const [leastRecent] = this.listedVersions.keys();
        this.listedVersions.delete(leastRecent);
        this.listedHashes.delete(leastRecent);
      }
    }
    return hash;
  }

  /**
   * Whether the tool list `sessionId` was last listed here named `name`: `undefined` when this process doesn't know
   * (the session never listed here, or its list is no longer remembered).
   */
  wasListed(sessionId: string | undefined, name: string): boolean | undefined {
    const hash = sessionId === undefined ? undefined : this.listedHashes.get(sessionId)?.at(-1);
    return hash === undefined ? undefined : this.wasListedIn(hash, name);
  }

  /** Whether `sessionId` was given the tool list with surface hash `hash` here (one of its latest lists). */
  wasGiven(sessionId: string | undefined, hash: string): boolean {
    return sessionId !== undefined && this.listedHashes.get(sessionId)?.includes(hash) === true;
  }

  /** Whether the tool list with surface hash `hash` named `name`: `undefined` when this process doesn't know it. */
  wasListedIn(hash: string, name: string): boolean | undefined {
    return this.listedNames.get(hash)?.has(name);
  }

  /** Whether the tool list changed since `sessionId` last listed it. */
  isStale(sessionId: string | undefined): boolean {
    const listed = sessionId === undefined ? undefined : this.listedVersions.get(sessionId);
    return listed !== undefined && listed < this.toolsVersion;
  }

  /**
   * Send `sessionId` a `tools/list_changed` when it is connected here, and answer it as current until the list
   * changes again. A 2026-07-28 or stateless request, or a session connected to another process, is sent nothing.
   */
  refreshSession(sessionId: string): void {
    if (this.listedVersions.has(sessionId)) this.listedVersions.set(sessionId, this.toolsVersion);
    if (!this.isConnectedSession(sessionId)) return;
    this.scope.notifications.sendNotificationToSession(sessionId, 'notifications/tools/list_changed');
  }

  /** The id of a 2026-07-28 or stateless request names that request, not a session that can be told of a change. */
  private isConnectedSession(sessionId: string | undefined): sessionId is string {
    if (!sessionId || sessionId === STATELESS_SESSION_ID) return false;
    return this.scope.notifications.getRegisteredServer(sessionId) !== undefined;
  }

  private registryOf(kind: ListChangedKind): SurfaceRegistry {
    return this.scope[kind];
  }

  /** What the server's `enabled` maps `entry` to; off, and logged, when it throws or answers something else. */
  private resolveServerSwitch(
    resolver: EnabledResolver,
    kind: ListChangedKind,
    entry: SurfaceEntry,
  ): EnabledOption | undefined {
    const ref = entryRefOf(kind, entry);
    const label = `${ref.kind} "${ref.uri ?? ref.uriTemplate ?? ref.fullName}"`;
    try {
      const answer = resolver(ref);
      if (answer === undefined || isEnabledOption(answer)) return answer;
      this.scope.logger.warn(
        `The server's enabled answered ${label} with something that is neither a boolean nor an EnabledSource, so it is off`,
      );
    } catch (error) {
      this.scope.logger.warn(`The server's enabled failed for ${label}, so it is off: ${messageOf(error)}`);
    }
    return false;
  }

  /** Subscribe to the sources the `kind` entries use now, and let go of those no entry uses any more. */
  private followSources(kind: ListChangedKind): void {
    const used = new Set(
      this.registryOf(kind)
        .listAllInstances()
        .flatMap((entry) => {
          const switches = this.enabledOf(kind, entry);
          return Array.isArray(switches) ? switches : [switches];
        })
        .filter(isEnabledSource),
    );
    const watched = this.sources.get(kind) ?? new Map<EnabledSource, () => void>();
    this.sources.set(kind, watched);
    for (const [source, unsubscribe] of watched) {
      if (used.has(source)) continue;
      unsubscribe();
      watched.delete(source);
    }
    for (const source of used) {
      if (watched.has(source)) continue;
      try {
        watched.set(
          source,
          source.subscribe(() => this.listChanged(kind)),
        );
      } catch (error) {
        watched.set(source, () => undefined);
        this.scope.logger.warn(`An enabled source of the ${kind} could not be followed: ${messageOf(error)}`);
      }
    }
  }
}
