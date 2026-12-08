/**
 * Availability filtering utilities.
 *
 * IMPORTANT ARCHITECTURAL NOTE:
 * Availability filtering is a **registry-level** concern, evaluated at boot time
 * against the process's runtime context (OS, runtime, deployment mode, NODE_ENV).
 *
 * This is fundamentally different from:
 * - **Authorization/auth** — request-scoped, evaluated per-session in HTTP flows
 * - **Rule-based filtering** — dynamic, policy-driven, evaluated at request time
 * - **hideFromDiscovery** — a soft hide from listing; the entry is still callable
 *
 * `availableWhen` is a hard constraint: if the runtime context doesn't match,
 * the entry is excluded from both discovery AND execution. It runs once at
 * registry initialization (boot) and the result is effectively frozen for the
 * lifetime of the process — the OS, runtime, and deployment mode don't change.
 */

import {
  checkEntryAvailability,
  getRuntimeContext,
  isEntryAvailable,
  type EntryAvailability,
  type RuntimeContext,
} from '@frontmcp/utils';

import { EntryUnavailableError } from '../../errors/mcp.error';
import { EntryValidationError } from '../../errors/registry.errors';
import type { FrontMcpLogger } from '../interfaces/logger.interface';

/** Who is calling (`availableWhen.surface`): the one axis that varies per call. */
export type CallSurface = NonNullable<EntryAvailability['surface']>[number];

const CALL_SURFACES: readonly string[] = [
  'mcp',
  'cli',
  'http-trigger',
  'job',
  'agent',
  'webmcp',
] satisfies CallSurface[];

/**
 * The surface a flow was called from, when its caller tagged one. The MCP request handlers tag
 * every call (`'mcp'`, or `'cli'` for the in-process client of a CLI build), an agent its model's
 * tool calls (`'agent'`), the WebMCP plugin the calls an in-browser agent makes through
 * `document.modelContext` (`'webmcp'`), and `this.callTool()` in a job, an agent or a channel
 * handling a webhook tags `'job'`, `'agent'` or `'http-trigger'`. A tool's own `this.callTool()` is
 * in-process dispatch and tags none.
 */
export function callSurfaceOf(ctx: unknown): CallSurface | undefined {
  const surface = (ctx as { surface?: unknown } | null | undefined)?.surface;
  return typeof surface === 'string' && CALL_SURFACES.includes(surface) ? (surface as CallSurface) : undefined;
}

/**
 * Whether `availableWhen.surface` offers an entry to a call from `surface`. A call without a surface
 * is not restricted by this axis (an empty `surface` list is refused by the process-wide check).
 */
export function isOfferedOnSurface(
  availability: EntryAvailability | undefined,
  surface: CallSurface | undefined,
): boolean {
  const offered = availability?.surface;
  return offered === undefined || surface === undefined || offered.includes(surface);
}

/**
 * How `availableWhen` answers a call that found an entry by name or URI.
 *
 * - `'not-offered'`: the call's surface is excluded. Answer as for an unknown entry, so a caller on
 *   that surface cannot tell the entry exists (an agent-only tool over MCP, say).
 * - `'unavailable'`: a process-wide axis (os, runtime, deployment, provider, target, env) excludes
 *   it. Listings already leave such entries out; a call by name must not reach them either.
 */
export function availabilityForCall(
  availability: EntryAvailability | undefined,
  surface: CallSurface | undefined,
): 'available' | 'not-offered' | 'unavailable' {
  if (!isOfferedOnSurface(availability, surface)) return 'not-offered';
  return isEntryAvailable(availability, getRuntimeContext()) ? 'available' : 'unavailable';
}

/**
 * The structured error for an entry a process-wide `availableWhen` axis excludes (issue #417), as
 * `tools/call` has answered since that issue.
 */
export function entryUnavailableError(
  entryType: string,
  entryName: string,
  availability: EntryAvailability | undefined,
  surface: CallSurface | undefined,
): EntryUnavailableError {
  const ctx = getRuntimeContext();
  const { missingAxes } = checkEntryAvailability(availability, ctx, surface ? { surface } : undefined);
  return new EntryUnavailableError(entryType, entryName, availability, { ...ctx, surface }, missingAxes);
}

/** The OS values FrontMCP reports: Node's `process.platform` values, and `'browser'` in its browser build. */
const KNOWN_OS = [
  'aix',
  'android',
  'darwin',
  'freebsd',
  'haiku',
  'linux',
  'openbsd',
  'sunos',
  'win32',
  'cygwin',
  'netbsd',
  'browser',
];

/** The values each process-wide axis can take; `env` is whatever NODE_ENV is set to, so it is not checked. */
const KNOWN_AVAILABILITY_VALUES: Readonly<Partial<Record<keyof EntryAvailability, readonly string[]>>> = {
  os: KNOWN_OS,
  platform: KNOWN_OS,
  runtime: ['node', 'bun', 'deno', 'edge', 'browser'],
  deployment: ['distributed', 'serverless', 'standalone', 'browser'],
  provider: ['bare', 'docker', 'vercel', 'lambda', 'cloudflare', 'netlify', 'azure', 'gcp', 'fly', 'render', 'railway'],
  target: ['unknown', 'node', 'distributed', 'cli', 'vercel', 'lambda', 'cloudflare', 'browser', 'sdk', 'mcpb'],
};

/** The values of `availableWhen` FrontMCP never reports, as `axis: "value"`; such a value never matches. */
export function unknownAvailabilityValues(availability: EntryAvailability | undefined): string[] {
  if (!availability) return [];
  const unknown: string[] = [];
  for (const [axis, known] of Object.entries(KNOWN_AVAILABILITY_VALUES)) {
    for (const value of (availability[axis as keyof EntryAvailability] as string[] | undefined) ?? []) {
      if (!known?.includes(value)) unknown.push(`${axis}: ${JSON.stringify(value)}`);
    }
  }
  return unknown;
}

/**
 * Refuse the entries whose `availableWhen` has a value FrontMCP never reports, such as `runtime: ["nodejs"]`: they
 * would never be available. Startup fails with `EntryValidationError`, naming each one (BC2-014).
 */
function reportUnknownAvailabilityValues<T extends { name: string; metadata: { availableWhen?: EntryAvailability } }>(
  registryKind: string,
  entries: readonly T[],
): void {
  const problems: string[] = [];
  for (const entry of entries) {
    const unknown = unknownAvailabilityValues(entry.metadata.availableWhen);
    if (unknown.length > 0) problems.push(`"${entry.name}" (${unknown.join(', ')})`);
  }
  if (problems.length > 0) {
    throw new EntryValidationError(
      registryKind.replace(/Registry$/, ''),
      `availableWhen has values FrontMCP never reports: ${problems.join('; ')}`,
    );
  }
}

/** Whether two entries can both be offered to one call: neither limits `surface`, or their surfaces share one. */
export function surfacesOverlap(first: EntryAvailability | undefined, second: EntryAvailability | undefined): boolean {
  if (!first?.surface || !second?.surface) return true;
  return first.surface.some((surface) => second.surface?.includes(surface));
}

/**
 * Refuse two entries of one owner (an app, the server) declared under the same name that are both available here:
 * only the first could be listed and called. Entries whose `availableWhen` keeps them apart (versions of a tool for
 * different runtimes, or surfaces) are allowed. Startup fails with `EntryValidationError` (BC2-015).
 */
export function reportDuplicateEntryNames<
  T extends { name: string; owner?: { kind: string; id: string }; metadata: { availableWhen?: EntryAvailability } },
>(entryType: string, entries: readonly T[]): void {
  const ctx = getRuntimeContext();
  const byOwnerAndName = new Map<string, T[]>();
  for (const entry of entries) {
    if (!isEntryAvailable(entry.metadata.availableWhen, ctx)) continue;
    const key = `${entry.owner?.kind ?? ''}:${entry.owner?.id ?? ''}\u0000${entry.name}`;
    const named = byOwnerAndName.get(key) ?? [];
    named.push(entry);
    byOwnerAndName.set(key, named);
  }

  const problems: string[] = [];
  for (const named of byOwnerAndName.values()) {
    const shadowing = named.filter((entry) =>
      named.some(
        (other) => other !== entry && surfacesOverlap(entry.metadata.availableWhen, other.metadata.availableWhen),
      ),
    );
    const [first] = shadowing;
    if (!first) continue;
    const where = first.owner ? ` in ${first.owner.kind} "${first.owner.id}"` : '';
    problems.push(`${entryType} "${first.name}" is declared ${shadowing.length} times${where}`);
  }
  if (problems.length > 0) throw new EntryValidationError(entryType, problems.join('; '));
}

/** An entry as its own name and its full name `owner.name` are read from it. */
export interface QualifiedNameEntry {
  name: string;
  fullName: string;
  owner?: { id: string };
  metadata: { availableWhen?: EntryAvailability };
}

/**
 * One line per pair of entries available here that a client could not tell apart by name: an entry whose name is
 * another entry's full name (`billing.refund` beside billing's `refund`), or two entries of different owners under
 * one full name (`a.b` + `c` and `a` + `b.c`). A list that qualifies colliding names would show both under one
 * name, and a call by that name would reach whichever is found first.
 */
export function describeQualifiedNameCollisions<T extends QualifiedNameEntry>(
  entryType: string,
  entries: readonly T[],
): string[] {
  const ctx = getRuntimeContext();
  const available = [...new Set(entries)].filter((entry) => isEntryAvailable(entry.metadata.availableWhen, ctx));
  const byName = new Map<string, T[]>();
  const byFullName = new Map<string, T[]>();
  for (const entry of available) {
    byName.set(entry.name, [...(byName.get(entry.name) ?? []), entry]);
    byFullName.set(entry.fullName, [...(byFullName.get(entry.fullName) ?? []), entry]);
  }
  const together = (a: T, b: T) => surfacesOverlap(a.metadata.availableWhen, b.metadata.availableWhen);
  const label = (entry: T) =>
    `${entryType.toLowerCase()} "${entry.name}"${entry.owner ? ` of "${entry.owner.id}"` : ''}`;

  const problems: string[] = [];
  for (const entry of available) {
    for (const other of byName.get(entry.fullName) ?? []) {
      if (other !== entry && together(entry, other)) {
        problems.push(`the name of ${label(other)} is the full name of ${label(entry)}`);
      }
    }
  }
  for (const [fullName, named] of byFullName) {
    const pair = named
      .flatMap((entry, index) => named.slice(index + 1).map((other) => [entry, other] as const))
      .find(([entry, other]) => other.owner?.id !== entry.owner?.id && together(entry, other));
    if (pair) problems.push(`"${fullName}" is the full name of both ${label(pair[0])} and ${label(pair[1])}`);
  }
  return problems;
}

/**
 * Log availability filtering results for a set of entries at registry boot time.
 *
 * Called once per registry during `initialize()` → `reindex()` cycle.
 * Produces:
 *   - info:    summary line "X/Y entries available (Z filtered by availableWhen)"
 *   - verbose: per-entry detail for filtered entries
 *   - warn:    entries with empty constraint arrays (always filtered, likely a bug)
 *   - throws:  `EntryValidationError` for entries with values FrontMCP never reports (BC2-014)
 *
 * @param registryKind - e.g. 'ToolRegistry', 'ResourceRegistry'
 * @param entries - all entries (local + adopted) with their metadata
 * @param logger - scoped logger
 */
export function logAvailabilityFiltering<T extends { name: string; metadata: { availableWhen?: EntryAvailability } }>(
  registryKind: string,
  entries: readonly T[],
  logger: FrontMcpLogger,
): void {
  reportUnknownAvailabilityValues(registryKind, entries);
  const ctx = getRuntimeContext();
  const constrained: T[] = [];
  const filtered: T[] = [];
  const emptyConstraints: T[] = [];
  const fields: (keyof EntryAvailability)[] = ['platform', 'runtime', 'deployment', 'env'];

  for (const entry of entries) {
    const aw = entry.metadata.availableWhen;
    if (!aw) continue;

    constrained.push(entry);

    // Warn about empty arrays — they match nothing, likely a config bug
    for (const field of fields) {
      const arr = aw[field];
      if (arr && arr.length === 0) {
        emptyConstraints.push(entry);
        break;
      }
    }

    if (!isEntryAvailable(aw, ctx)) {
      filtered.push(entry);
    }
  }

  // No constrained entries → nothing to log
  if (constrained.length === 0) return;

  const available = constrained.length - filtered.length;

  logger.info(
    `[${registryKind}] availability: ${entries.length} total, ` +
      `${constrained.length} with availableWhen constraint, ` +
      `${available} available, ${filtered.length} filtered ` +
      `[ctx: platform=${ctx.platform}, runtime=${ctx.runtime}, deployment=${ctx.deployment}, env=${ctx.env}]`,
  );

  // Log each filtered entry at verbose level
  for (const entry of filtered) {
    const aw = entry.metadata.availableWhen;
    logger.verbose(
      `[${registryKind}] filtered: "${entry.name}" — ` +
        `constraint=${JSON.stringify(aw)}, ` +
        `current=${formatContextForConstraint(aw!, ctx)}`,
    );
  }

  // Warn about empty constraint arrays
  for (const entry of emptyConstraints) {
    const aw = entry.metadata.availableWhen;
    const emptyFields = fields.filter((f) => aw?.[f]?.length === 0);
    logger.warn(
      `[${registryKind}] "${entry.name}" has empty availableWhen arrays ` +
        `for [${emptyFields.join(', ')}] — this entry will never be available. ` +
        `This is likely a configuration bug.`,
    );
  }
}

/**
 * Format only the context fields that the constraint cares about,
 * for concise log messages.
 */
function formatContextForConstraint(aw: EntryAvailability, ctx: RuntimeContext): string {
  const parts: string[] = [];
  if (aw.platform) parts.push(`platform=${ctx.platform}`);
  if (aw.runtime) parts.push(`runtime=${ctx.runtime}`);
  if (aw.deployment) parts.push(`deployment=${ctx.deployment}`);
  if (aw.env) parts.push(`env=${ctx.env}`);
  return parts.join(', ');
}
