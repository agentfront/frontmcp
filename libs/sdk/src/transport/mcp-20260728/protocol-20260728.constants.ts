/**
 * Constants for MCP protocol revision 2026-07-28.
 *
 * @see https://modelcontextprotocol.io/specification/2026-07-28/changelog
 */
import { PROTOCOL_2026_07_28 } from '@frontmcp/protocol';

/**
 * Every revision this server speaks, newest first.
 *
 * Advertised verbatim by `server/discover` and echoed in the `supported` array
 * of an `UnsupportedProtocolVersionError`. The older entries are load-bearing:
 * dropping one would strand every client that negotiated it.
 */
export const FRONTMCP_SUPPORTED_PROTOCOL_VERSIONS = [
  PROTOCOL_2026_07_28,
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

/** Revisions `initialize` negotiates: every supported one except 2026-07-28, which removed `initialize`. */
export const INITIALIZE_PROTOCOL_VERSIONS: readonly string[] = FRONTMCP_SUPPORTED_PROTOCOL_VERSIONS.filter(
  (version) => version !== PROTOCOL_2026_07_28,
);

/**
 * Revisions handled by the pre-existing session/`initialize` pipeline.
 *
 * A request declaring one of these is NOT claimed by the 2026 path, which is
 * what keeps the old behaviour bit-for-bit identical.
 */
export const LEGACY_PROTOCOL_VERSIONS = ['2024-10-07', '2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];

/** Methods that exist only in 2026-07-28. */
export const PROTOCOL_20260728_ONLY_METHODS = ['server/discover', 'subscriptions/listen'];

/** HTTP header names mirrored from the JSON-RPC body (SEP-2243). */
export const MCP_HEADERS = {
  protocolVersion: 'mcp-protocol-version',
  method: 'mcp-method',
  name: 'mcp-name',
  /** Prefix for `x-mcp-header`-derived parameter headers. */
  paramPrefix: 'mcp-param-',
} as const;

/** Methods whose `Mcp-Name` header is sourced from `params.name`. */
export const NAME_FROM_PARAMS_NAME = [
  'tools/call',
  'prompts/get',
  'events/subscribe',
  'events/unsubscribe',
  'events/poll',
  'events/stream',
];

/** Methods whose `arguments` a client repeats as `Mcp-Param-*` headers, where the schema of the tool or event asks for it. */
export const ARGUMENTS_AS_HEADERS = [
  'tools/call',
  'events/subscribe',
  'events/unsubscribe',
  'events/poll',
  'events/stream',
];

/** Methods whose `Mcp-Name` header is sourced from `params.uri`. */
export const NAME_FROM_PARAMS_URI = ['resources/read'];

/** Methods whose `Mcp-Name` header is sourced from `params.taskId`, so a proxy finds the instance that runs the task. */
export const NAME_FROM_PARAMS_TASK_ID = ['tasks/get', 'tasks/update', 'tasks/cancel'];

/** The parameter a method's `Mcp-Name` header repeats; `undefined` for a method that sends none. */
export function nameParamOf(method: string): 'name' | 'uri' | 'taskId' | undefined {
  if (NAME_FROM_PARAMS_NAME.includes(method)) return 'name';
  if (NAME_FROM_PARAMS_URI.includes(method)) return 'uri';
  return NAME_FROM_PARAMS_TASK_ID.includes(method) ? 'taskId' : undefined;
}

/**
 * Default `ttlMs` per cacheable method.
 *
 * Conservative on purpose: list endpoints change rarely and benefit most from
 * caching, while `resources/read` is content that a server may regenerate, so
 * it defaults to "revalidate every time" rather than risking a stale read.
 */
export const DEFAULT_CACHE_TTL_MS: Record<string, number> = {
  'server/discover': 300_000,
  'tools/list': 60_000,
  'prompts/list': 60_000,
  'resources/list': 60_000,
  'resources/templates/list': 60_000,
  'resources/read': 0,
  'skills/list': 60_000,
  'skills/get': 60_000,
  'resources/directory/read': 60_000,
};

/** Methods whose results MUST carry `ttlMs` + `cacheScope` (`CacheableResult`). */
export const CACHEABLE_METHODS = Object.keys(DEFAULT_CACHE_TTL_MS);

/**
 * MCP extensions this server advertises under `capabilities.extensions`.
 *
 * Keys follow the `_meta` naming rules (mandatory reverse-DNS prefix).
 */
export const ADVERTISED_EXTENSIONS: Record<string, Record<string, unknown>> = {
  'io.modelcontextprotocol/tasks': {},
};
