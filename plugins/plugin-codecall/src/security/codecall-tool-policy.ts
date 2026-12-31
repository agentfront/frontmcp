// file: plugins/plugin-codecall/src/security/codecall-tool-policy.ts
//
// The single decision for "may CodeCall touch this tool", shared by discovery and
// execution.
//
// GHSA-6w3j-82v5-6qrr: this policy used to live only inside
// `ToolSearchService.shouldIndexTool` — a private method named for *indexing*. Discovery
// honoured `enabledInCodeCall`, `includeTools` and the blocked namespaces; the execution
// path honoured none of them, so an excluded tool stayed callable by name. Keeping the
// decision here, with both callers delegating to it, is what stops the two drifting apart
// again.
//
// The two callers must also build the same subject. Execution once judged `fullName`
// (`crm:admin:deleteUser`) while search judged `name` (`admin:deleteUser`), so a name-based
// `includeTools` filter hid a tool from search and let `callTool` run it. Both now go through
// `toCodeCallPolicyTool`, and `includeTools` receives one object from `toToolFilterInfo`.

import { isAppOnlyTool, lookupTool } from '@frontmcp/sdk';
import { canonicalJson } from '@frontmcp/utils';

import type {
  CodeCallFilterToolAnnotations,
  CodeCallFilterToolMetadata,
  CodeCallMode,
  CodeCallToolMetadata,
  DirectCallsFilterFn,
  IncludeToolsFilterFn,
  IncludeToolsFilterToolInfo,
} from '../codecall.types';

/** Namespaces CodeCall never calls, whatever the configuration says. */
const BLOCKED_NAMESPACE_PATTERNS: readonly RegExp[] = Object.freeze([/^system[.:]/, /^internal[.:]/, /^__/]);

/** An owner in a registry entry's lineage: an app, adapter, plugin or the scope. */
interface CodeCallPolicyOwner {
  kind?: string;
  id?: string;
}

/** A registry entry as the policy reads it: a `ToolEntry`, or anything shaped like one. */
export interface CodeCallPolicyEntry {
  name: string;
  fullName: string;
  owner?: CodeCallPolicyOwner;
  metadata?: {
    aliases?: readonly string[];
    description?: string;
    tags?: string[];
    visibility?: string;
    codecall?: CodeCallToolMetadata;
    annotations?: CodeCallFilterToolAnnotations;
    availableWhen?: { surface?: readonly string[] };
    _meta?: Record<string, unknown>;
  };
}

/**
 * Whether the caller CodeCall acts for may reach a tool, by its `availableWhen.surface`.
 *
 * CodeCall runs tools on behalf of the client that called `codecall.*`, so a tool that client's own
 * `tools/call` would not find (an agent-only tool, for an MCP client) must not be reachable, or
 * even visible, through CodeCall. A caller with no surface (in-process dispatch) is not restricted.
 */
export function isOfferedToCaller(
  availableWhen: { surface?: readonly string[] } | undefined,
  surface: string | undefined,
): boolean {
  const offered = availableWhen?.surface;
  return offered === undefined || surface === undefined || offered.includes(surface);
}

/** The policy's view of one tool. Build it with `toCodeCallPolicyTool`. */
export interface CodeCallPolicyTool {
  /** The tool's own name: the `name` search indexes and `includeTools` receives. */
  name: string;
  /** The qualified `<owner>.<name>` spelling, which the flow dispatches as well. */
  fullName?: string;
  /**
   * Further spellings, such as the name the caller asked for.
   *
   * The namespace rules deny under every spelling, because judging one lets another through.
   * No allow decision ever reads an alias.
   */
  aliases?: string[];
  appId?: string;
  description?: string;
  tags?: string[];
  hidden?: boolean;
  /** Its `_meta.ui.visibility` leaves out `'model'`: a tool the MCP Apps page calls, not the model. */
  pageOnly?: boolean;
  codecall?: CodeCallToolMetadata;
  /** The tool's MCP annotations, for `includeTools` and `directCalls.filter`. */
  annotations?: CodeCallFilterToolAnnotations;
  /** The tool's declared metadata, for `includeTools` and `directCalls.filter`. */
  metadata?: CodeCallFilterToolMetadata;
}

export interface CodeCallPolicyConfig {
  mode: CodeCallMode;
  includeTools?: IncludeToolsFilterFn;
}

/** The `directCalls` options, which narrow `codecall.invoke` beyond the base policy. */
export interface CodeCallDirectCallsConfig {
  enabled: boolean;
  allowedTools?: string[];
  filter?: DirectCallsFilterFn;
}

export type CodeCallPolicyDecision = { allowed: true } | { allowed: false; reason: string };

/** A decision that also carries the entry it was made for, so callers use that exact entry. */
export type CodeCallToolAccess<T> = AllowedCodeCallTool<T> | { allowed: false; reason: string };

/** A tool that CodeCall may call, with its annotations as they were then: the entry can get others in place. */
export interface AllowedCodeCallTool<T> {
  allowed: true;
  entry: T;
  annotations: string;
}

const ALLOWED: CodeCallPolicyDecision = { allowed: true };

function deny(reason: string): { allowed: false; reason: string } {
  return { allowed: false, reason };
}

interface ToolLineageScope {
  tools?: { lineageOf?(entry: unknown): readonly CodeCallPolicyOwner[] | undefined };
}

/**
 * The app a tool belongs to, found anywhere in its lineage in the scope's tool registry.
 *
 * A tool an app's adapter or plugin provides is owned by that adapter or plugin, so reading only
 * `owner` gave it no app, and an `includeTools: (t) => t.appId !== 'admin'` filter let it through.
 */
export function codeCallAppIdOf(scope: unknown, entry: CodeCallPolicyEntry): string | undefined {
  const lineage = (scope as ToolLineageScope | undefined)?.tools?.lineageOf?.(entry) ?? [];
  const owners = entry.owner ? [...lineage, entry.owner] : lineage;
  return owners.find((owner) => owner.kind === 'app')?.id;
}

/**
 * Build the policy subject for a registry entry.
 *
 * Search indexing, `describe` and execution all build their subject here, so none of them can
 * judge a different name than the others. Pass the scope so `appId` names the app of a tool its
 * adapters or plugins provide.
 */
export function toCodeCallPolicyTool(
  entry: CodeCallPolicyEntry,
  requestedName?: string,
  scope?: unknown,
): CodeCallPolicyTool {
  const { metadata } = entry;
  return {
    name: entry.name || entry.fullName,
    fullName: entry.fullName,
    aliases: requestedName ? [requestedName] : undefined,
    appId: codeCallAppIdOf(scope, entry),
    description: metadata?.description,
    tags: metadata?.tags,
    // `internal` tools refuse every external tools/call, CodeCall's included, so no surface may offer them.
    hidden: metadata?.visibility === 'hidden' || metadata?.visibility === 'internal',
    pageOnly: isAppOnlyTool(metadata ?? {}),
    codecall: metadata?.codecall,
    annotations: metadata?.annotations,
    metadata: metadata as CodeCallFilterToolMetadata | undefined,
  };
}

function isPlainData(value: object): boolean {
  if (Array.isArray(value)) return true;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * A deep, frozen copy of the plain objects and arrays in `value`, so a filter cannot change what
 * the next decision reads (`codecall`, `tags`, `annotations`, ...). Every policy input is plain
 * data; anything else (functions, schemas, class instances) is handed over as is. `copies` maps
 * each source object to its copy, so shared and cyclic references stay shared.
 */
function readOnlyCopy<T>(value: T, copies: WeakMap<object, unknown>): T {
  if (typeof value !== 'object' || value === null || !isPlainData(value)) return value;
  const existing = copies.get(value);
  if (existing !== undefined) return existing as T;

  const copy: object = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value) as object | null);
  copies.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    if (!Object.prototype.propertyIsEnumerable.call(value, key)) continue;
    // defineProperty, not assignment: an own `__proto__` key stays a key, as in the source.
    Object.defineProperty(copy, key, {
      value: readOnlyCopy(Reflect.get(value, key), copies),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.freeze(copy) as T;
}

/**
 * The object `includeTools` and `directCalls.filter` receive, wherever the policy runs.
 *
 * It carries the tool's annotations and metadata as well as its name, app and tags: a filter
 * written against `tool.metadata.annotations.destructiveHint` (or `tool.annotations`) must see
 * the value, or it silently excludes nothing. Everything in it is a read-only copy.
 */
export function toToolFilterInfo(tool: CodeCallPolicyTool): IncludeToolsFilterToolInfo {
  const copies = new WeakMap<object, unknown>();
  const annotations = readOnlyCopy(tool.annotations, copies);
  const metadata = tool.metadata
    ? readOnlyCopy({ ...tool.metadata, ...(annotations ? { annotations: tool.annotations } : {}) }, copies)
    : undefined;
  return {
    name: tool.name,
    fullName: tool.fullName,
    appId: tool.appId,
    source: tool.codecall?.source,
    description: tool.description,
    tags: readOnlyCopy(tool.codecall?.tags ?? tool.tags, copies),
    annotations,
    metadata,
  };
}

function ownNamesOf(tool: CodeCallPolicyTool): string[] {
  return [tool.name, tool.fullName].filter((candidate): candidate is string => !!candidate);
}

/**
 * Decide whether CodeCall may reach `tool`.
 *
 * Discovery and execution both call this. A tool the policy denies must be absent from
 * search results AND rejected at `callTool` — hiding it from search is not authorization.
 */
export function checkCodeCallToolPolicy(
  tool: CodeCallPolicyTool,
  config: CodeCallPolicyConfig,
): CodeCallPolicyDecision {
  const { name } = tool;
  const spellings = [...ownNamesOf(tool), ...(tool.aliases ?? [])];

  if (spellings.some((candidate) => candidate.startsWith('codecall.') || candidate.startsWith('codecall:'))) {
    return deny('CodeCall meta-tools are not callable from CodeCall');
  }

  for (const candidate of spellings) {
    if (BLOCKED_NAMESPACE_PATTERNS.some((pattern) => pattern.test(candidate))) {
      return deny(`Tool "${candidate}" is in a namespace CodeCall never calls`);
    }
  }

  if (tool.hidden === true) {
    return deny(`Tool "${name}" is hidden from discovery`);
  }

  // Whatever client carries the call, what CodeCall offers goes to the model.
  if (tool.pageOnly === true) {
    return deny(`Tool "${name}" is for its app page only`);
  }

  const enabled = tool.codecall?.enabledInCodeCall;

  switch (config.mode) {
    case 'codecall_only':
    case 'metadata_driven':
      if (enabled === false) {
        return deny(`Tool "${name}" sets enabledInCodeCall: false`);
      }
      break;

    case 'codecall_opt_in':
      if (enabled !== true) {
        return deny(`Tool "${name}" has not opted in to CodeCall`);
      }
      break;

    default:
      // An unrecognised mode must fail closed, not fall through to allowed.
      return deny(`Unknown CodeCall mode: ${String(config.mode)}`);
  }

  if (config.includeTools && !config.includeTools(toToolFilterInfo(tool))) {
    return deny(`Tool "${name}" is excluded by the includeTools filter`);
  }

  return ALLOWED;
}

/**
 * A tool the policy cannot evaluate is denied.
 *
 * `callTool` receives a bare string, so a name matching no resolvable tool would otherwise
 * skip every metadata-driven check above and fall straight through to `tools:call-tool`.
 */
export function denyUnknownTool(name: string): { allowed: false; reason: string } {
  return deny(`Tool "${name}" is not available through CodeCall`);
}

interface ResolvableEntry {
  name: string;
  fullName: string;
  metadata?: { aliases?: readonly string[] };
}

interface ToolResolutionScope {
  tools?: { getTools(includeHidden: boolean): readonly ResolvableEntry[] };
}

/** The tool a name reaches, found as `tools/call` finds it, so the entry judged here is the one the call flow runs. */
export function resolveCodeCallTool<T extends ResolvableEntry>(scope: unknown, name: string): T | undefined {
  if (!(scope as ToolResolutionScope | undefined)?.tools) return undefined;
  return lookupTool(scope as Parameters<typeof lookupTool>[0], name) as unknown as T | undefined;
}

/**
 * The name CodeCall calls a tool by, and tells a caller to: its own name, or its full name `owner.name` where its own
 * name reaches another tool (two apps with a tool of one name).
 */
export function callNamesOf(scope: unknown): (entry: Pick<ResolvableEntry, 'name' | 'fullName'>) => string {
  // The full name of the one tool in the scope that answers to a name, or null where several do
  const answering = new Map<string, string | null>();
  for (const { name, fullName } of (scope as ToolResolutionScope | undefined)?.tools?.getTools(true) ?? []) {
    for (const answered of new Set([name, fullName]))
      answering.set(answered, answering.has(answered) ? null : fullName);
  }
  return ({ name, fullName }) => {
    if (answering.get(name) === fullName) return name;
    const reached = resolveCodeCallTool(scope, name);
    return reached === undefined || reached.fullName === fullName ? name : fullName;
  };
}

/**
 * Apply the `directCalls` options to a `codecall.invoke` request.
 *
 * These options were declared in the plugin schema and read by nothing, so `codecall.invoke`
 * proxied the entire registry regardless of how an operator configured it. They narrow the
 * base policy; they never widen it.
 */
export function checkDirectCallPolicy(
  tool: CodeCallPolicyTool,
  directCalls: CodeCallDirectCallsConfig | undefined,
): CodeCallPolicyDecision {
  // Leaving `directCalls` unset keeps direct invocation available, as it has always been.
  if (!directCalls) return ALLOWED;

  if (directCalls.enabled === false) {
    return deny('Direct tool invocation is disabled');
  }

  // A bare name or a qualified one both list the tool; the caller's own spelling never does.
  const { allowedTools } = directCalls;
  if (allowedTools && !ownNamesOf(tool).some((ownName) => allowedTools.includes(ownName))) {
    return deny(`Tool "${tool.name}" is not in the direct-call allowlist`);
  }

  if (directCalls.filter && !directCalls.filter(toToolFilterInfo(tool))) {
    return deny(`Tool "${tool.name}" is excluded by the directCalls filter`);
  }

  return ALLOWED;
}

interface PolicyConfigReader {
  get(key: string): unknown;
}

/** Read the base policy options from the plugin config. */
export function readCodeCallPolicyConfig(config: PolicyConfigReader): CodeCallPolicyConfig {
  return {
    // An absent mode means an unparsed/partial config, not a hostile one: fall back to the
    // schema's own documented default rather than denying every call. An unrecognised mode
    // still fails closed inside the policy's switch.
    mode: (config.get('mode') ?? 'codecall_only') as CodeCallMode,
    includeTools: config.get('includeTools') as IncludeToolsFilterFn | undefined,
  };
}

/** What a decision about one tool depends on besides the tool. */
export interface CodeCallAccessOptions {
  /** The call is a `codecall.invoke`: the `directCalls` options apply too. */
  directCall?: boolean;
  /** The surface of the call CodeCall is serving (`getCallSurface()`): a tool it could not call is denied here too. */
  surface?: string;
}

/**
 * Resolve a tool name and decide whether CodeCall may reach it.
 *
 * The one entry point for the meta-tools: `codecall.execute` calls it for every `callTool`
 * and `getTool`, `codecall.describe` for every name it is asked about, and `codecall.invoke`
 * for its single target with `directCall: true`. Sharing it is the point — the advisory
 * existed because execution and discovery each had their own answer.
 *
 * An allow decision carries the resolved entry. Callers describe or run that entry rather than
 * looking the name up again, which could land on a different tool than the one judged.
 */
export function checkCodeCallToolAccess<T extends CodeCallPolicyEntry = CodeCallPolicyEntry>(
  scope: unknown,
  config: PolicyConfigReader,
  name: string,
  options: CodeCallAccessOptions = {},
): CodeCallToolAccess<T> {
  const entry = resolveCodeCallTool<T>(scope, name);
  if (!entry) return denyUnknownTool(name);
  return judgeCodeCallTool(scope, config, entry, name, options);
}

/** The policy's answer for a name a script uses; with a call's place in the run, the answer for that call. */
export type JudgeTool<T> = (name: string, callIndex?: number) => CodeCallToolAccess<T>;

/**
 * Judges each call of a run once, with `judge`, by the call's place in the run: its budgets, its review and its run go
 * by one entry, whatever is registered or removed in between. A name without a call is judged anew each time.
 */
export function judgeEachCallOnce<T>(judge: (name: string) => CodeCallToolAccess<T>): JudgeTool<T> {
  const judged = new Map<number, CodeCallToolAccess<T>>();
  return (name, callIndex) => {
    if (callIndex === undefined) return judge(name);
    const access = judged.get(callIndex) ?? judge(name);
    judged.set(callIndex, access);
    return access;
  };
}

function judgeCodeCallTool<T extends CodeCallPolicyEntry>(
  scope: unknown,
  config: PolicyConfigReader,
  entry: T,
  name: string,
  options: CodeCallAccessOptions,
): CodeCallToolAccess<T> {
  if (!isOfferedToCaller(entry.metadata?.availableWhen, options.surface)) {
    return deny(`Tool "${name}" is not offered on the caller's surface "${options.surface}"`);
  }

  const policyTool = toCodeCallPolicyTool(entry, name, scope);

  const baseDecision = checkCodeCallToolPolicy(policyTool, readCodeCallPolicyConfig(config));
  if (!baseDecision.allowed) return baseDecision;

  if (options.directCall) {
    const directDecision = checkDirectCallPolicy(
      policyTool,
      config.get('directCalls') as CodeCallDirectCallsConfig | undefined,
    );
    if (!directDecision.allowed) return directDecision;
  }

  return { allowed: true, entry, annotations: annotationsOf(entry) };
}

function annotationsOf({ metadata }: CodeCallPolicyEntry): string {
  return canonicalJson(metadata?.annotations ?? {});
}

/**
 * Whether the decision `judged` holds for `found`, the tool the call flow found for the call: the same entry, or a new
 * entry of that tool which the policy allows too, with the annotations, which the review reads, as they were. The
 * entry changes between the two when a lazy app loads, or when a tool is registered or removed while a person is asked
 * to approve the call.
 */
export function isJudgedTool(
  scope: unknown,
  config: PolicyConfigReader,
  judged: AllowedCodeCallTool<CodeCallPolicyEntry>,
  found: CodeCallPolicyEntry,
  options: CodeCallAccessOptions,
): boolean {
  if (annotationsOf(found) !== judged.annotations) return false;
  if (found === judged.entry) return true;
  return (
    found.fullName === judged.entry.fullName && judgeCodeCallTool(scope, config, found, found.name, options).allowed
  );
}
