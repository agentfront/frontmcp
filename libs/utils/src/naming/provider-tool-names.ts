import { shortHash } from './naming';

/** The function-name rule OpenAI and Anthropic share: `^[a-zA-Z0-9_-]{1,64}$`. */
export const PROVIDER_TOOL_NAME_MAX_LENGTH = 64;

const PROVIDER_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** The two-way map between MCP tool names and the names an LLM provider accepts, for one set of tools. */
export interface ProviderToolNames {
  /** The provider name of an MCP tool name; a name not in the set is returned as it is. */
  toProvider(name: string): string;
  /** The MCP tool name of a provider name; a name not in the set is returned as it is. */
  toMcp(name: string): string;
  /** Each MCP tool name of the set and its provider name. */
  readonly assigned: ReadonlyMap<string, string>;
}

/** Whether a provider accepts `name` as a function name as it is. */
export function isProviderToolName(name: string): boolean {
  return PROVIDER_TOOL_NAME.test(name);
}

/**
 * Maps a set of MCP tool names to names an LLM provider accepts (`^[a-zA-Z0-9_-]{1,64}$`), and back.
 *
 * A name the provider accepts keeps it. Any other character becomes `_` (`status-tools.get_status` gives
 * `status-tools_get_status`). A name that is still too long, or that another name already took, is cut and ends in
 * `_` and a hash of the MCP name, so two MCP names never share a provider name.
 *
 * With `earlier`, the map of an earlier list, every name it held keeps its provider name, listed again or not, so a
 * model answering a request built from that list still calls the tool it was offered; a new name never takes one.
 */
export function mapProviderToolNames(names: Iterable<string>, earlier?: ProviderToolNames): ProviderToolNames {
  const unique = [...new Set(names)];
  const mcpByProvider = new Map<string, string>();
  const providerByMcp = new Map<string, string>();
  const assign = (mcpName: string, providerName: string) => {
    mcpByProvider.set(providerName, mcpName);
    providerByMcp.set(mcpName, providerName);
  };
  for (const [mcpName, providerName] of earlier?.assigned ?? []) assign(mcpName, providerName);
  // Names that are already valid keep them, whatever order the set came in
  for (const name of unique) {
    if (!providerByMcp.has(name) && isProviderToolName(name) && !mcpByProvider.has(name)) assign(name, name);
  }
  // The others in a fixed order, so one set always maps the same way
  for (const name of unique.filter((candidate) => !providerByMcp.has(candidate)).sort()) {
    const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, '_') || '_';
    if (cleaned.length <= PROVIDER_TOOL_NAME_MAX_LENGTH && !mcpByProvider.has(cleaned)) {
      assign(name, cleaned);
      continue;
    }
    assign(name, hashedName(cleaned, name, mcpByProvider));
  }
  return {
    toProvider: (name) => providerByMcp.get(name) ?? name,
    toMcp: (name) => mcpByProvider.get(name) ?? name,
    assigned: providerByMcp,
  };
}

function hashedName(cleaned: string, mcpName: string, taken: ReadonlyMap<string, string>): string {
  for (let attempt = 0; ; attempt++) {
    const suffix = `_${shortHash(attempt === 0 ? mcpName : `${mcpName}#${attempt}`)}`;
    const candidate = `${cleaned.slice(0, PROVIDER_TOOL_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}
