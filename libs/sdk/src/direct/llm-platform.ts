/**
 * LLM Platform Detection and Formatting
 *
 * Detects LLM platform from clientInfo and formats tools/results accordingly.
 */

import type { CallToolResult, Tool as McpTool, TextContent } from '@frontmcp/protocol';
import { mapProviderToolNames, type ProviderToolNames } from '@frontmcp/utils';

import { isAppOnlyTool } from '../tool/ui/app-only-tools';
import type { ClientInfo, LLMPlatform } from './client.types';

/**
 * Client info presets for each LLM platform.
 * Used by LLM-specific connect helpers.
 */
export const PLATFORM_CLIENT_INFO: Record<LLMPlatform, ClientInfo> = {
  openai: { name: 'openai', version: '1.0.0' },
  claude: { name: 'claude', version: '1.0.0' },
  langchain: { name: 'langchain', version: '1.0.0' },
  'vercel-ai': { name: 'vercel-ai', version: '1.0.0' },
  raw: { name: 'mcp-client', version: '1.0.0' },
};

/**
 * Detect LLM platform from clientInfo.
 *
 * @param clientInfo - MCP client info from handshake
 * @returns Detected LLM platform
 *
 * @example
 * ```typescript
 * detectPlatform({ name: 'openai-agent', version: '1.0.0' }); // 'openai'
 * detectPlatform({ name: 'claude', version: '1.0.0' }); // 'claude'
 * detectPlatform({ name: 'my-agent', version: '1.0.0' }); // 'raw'
 * ```
 */
export function detectPlatform(clientInfo: ClientInfo): LLMPlatform {
  const name = clientInfo.name.toLowerCase();

  if (name.includes('openai') || name.includes('gpt')) {
    return 'openai';
  }
  if (name.includes('claude') || name.includes('anthropic')) {
    return 'claude';
  }
  if (name.includes('langchain')) {
    return 'langchain';
  }
  if (name.includes('vercel') || name.includes('ai-sdk')) {
    return 'vercel-ai';
  }

  return 'raw';
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenAI Types
// ─────────────────────────────────────────────────────────────────────────────

/** OpenAI function calling tool format */
export interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    /** `true` when every argument (and every property of an object argument) is required, as strict mode needs. */
    strict: boolean;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Claude Types
// ─────────────────────────────────────────────────────────────────────────────

/** Anthropic Claude tool format */
export interface ClaudeTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

// ─────────────────────────────────────────────────────────────────────────────
// LangChain Types
// ─────────────────────────────────────────────────────────────────────────────

/** LangChain tool schema format */
export interface LangChainTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Vercel AI Types
// ─────────────────────────────────────────────────────────────────────────────

/** Vercel AI SDK tool format */
export interface VercelAITool {
  description: string;
  parameters: Record<string, unknown>;
}

/** Vercel AI tools map */
export type VercelAITools = Record<string, VercelAITool>;

// ─────────────────────────────────────────────────────────────────────────────
// Platform-Agnostic Types
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Union of all platform-specific tool formats.
 * Returned by formatToolsForPlatform based on detected platform.
 */
export type FormattedTools = OpenAITool[] | ClaudeTool[] | LangChainTool[] | VercelAITools | McpTool[];

/** One JSON value, as the Vercel AI SDK passes a tool's result to the model. */
export type JsonToolResult = string | number | boolean | null | JsonToolResult[] | { [key: string]: JsonToolResult };

/**
 * Union of all platform-specific tool result formats, returned by formatResultForPlatform: a `string` for OpenAI and
 * LangChain, a JSON value for the Vercel AI SDK, the `content` blocks for Claude, the whole result for raw MCP.
 */
export type FormattedToolResult = string | JsonToolResult | CallToolResult | CallToolResult['content'];

// ─────────────────────────────────────────────────────────────────────────────
// Tool Formatting
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Sanitize JSON schema for OpenAI strict mode.
 * OpenAI requires 'additionalProperties: false' for strict mode.
 *
 * Handles:
 * - Object types: adds additionalProperties: false
 * - Nested properties: recursively sanitizes
 * - Array items: recursively sanitizes
 * - Composition keywords (allOf, oneOf, anyOf): recursively sanitizes each variant
 */
function sanitizeSchemaForOpenAI(schema: Record<string, unknown>): Record<string, unknown> {
  // Clone to avoid mutating original
  const result = { ...schema };

  // Enforce additionalProperties: false for OpenAI strict mode compliance
  if (result['type'] === 'object') {
    result['additionalProperties'] = false;
  }

  // Recursively handle nested objects in properties
  if (result['properties'] && typeof result['properties'] === 'object') {
    const properties = result['properties'] as Record<string, Record<string, unknown>>;
    const sanitizedProperties: Record<string, Record<string, unknown>> = {};

    for (const [key, value] of Object.entries(properties)) {
      if (value && typeof value === 'object') {
        sanitizedProperties[key] = sanitizeSchemaForOpenAI(value);
      } else {
        sanitizedProperties[key] = value;
      }
    }

    result['properties'] = sanitizedProperties;
  }

  // Recursively handle array items
  if (result['items'] && typeof result['items'] === 'object') {
    result['items'] = sanitizeSchemaForOpenAI(result['items'] as Record<string, unknown>);
  }

  // Recursively handle composition keywords (allOf, oneOf, anyOf)
  for (const keyword of ['allOf', 'oneOf', 'anyOf'] as const) {
    if (Array.isArray(result[keyword])) {
      result[keyword] = (result[keyword] as Record<string, unknown>[]).map((variant) =>
        variant && typeof variant === 'object' ? sanitizeSchemaForOpenAI(variant) : variant,
      );
    }
  }

  return result;
}

/** The schemas nested in `schema`: its properties, items, variants and definitions. */
function nestedSchemas(schema: Record<string, unknown>): unknown[] {
  const nested: unknown[] = [];
  for (const keyword of ['properties', '$defs', 'definitions'] as const) {
    const map = schema[keyword];
    if (map && typeof map === 'object') nested.push(...Object.values(map));
  }
  const items = schema['items'];
  nested.push(...(Array.isArray(items) ? items : [items]));
  for (const keyword of ['allOf', 'oneOf', 'anyOf'] as const) {
    const variants = schema[keyword];
    if (Array.isArray(variants)) nested.push(...variants);
  }
  return nested;
}

/**
 * Whether OpenAI's strict mode takes `schema` as it is: strict mode needs every property of every object in its
 * `required`. A tool with an optional argument is sent with `strict: false`, so the model may leave the argument out:
 * OpenAI refuses a strict schema with an optional property.
 */
function fitsOpenAIStrictMode(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object') return true;
  const node = schema as Record<string, unknown>;
  const properties = node['properties'];
  if (properties && typeof properties === 'object') {
    const required = Array.isArray(node['required']) ? (node['required'] as unknown[]) : [];
    if (Object.keys(properties).some((key) => !required.includes(key))) return false;
  }
  return nestedSchemas(node).every(fitsOpenAIStrictMode);
}

/**
 * Format MCP tools for the specified LLM platform. A tool for an MCP Apps page only (`_meta.ui.visibility: ['app']`)
 * is left out of every format for a model, and kept in `raw`.
 *
 * OpenAI, Claude, LangChain and Vercel AI get tool names their providers accept (`^[a-zA-Z0-9_-]{1,64}$`):
 * `status-tools.get_status` is listed as `status-tools_get_status`, and a name that is still too long or taken ends in
 * a short hash. Map a name the model calls back with `names.toMcp()` (the Direct client does it in `callTool()`).
 *
 * @param mcpTools - MCP tools from listTools()
 * @param platform - Target LLM platform
 * @param names - The name map to use; by default one built from `mcpTools`
 * @returns Tools formatted for the platform
 */
export function formatToolsForPlatform(
  mcpTools: McpTool[],
  platform: LLMPlatform,
  names: ProviderToolNames = providerToolNamesFor(mcpTools, platform),
): FormattedTools {
  let tools = mcpTools;
  if (platform !== 'raw')
    tools = mcpTools
      .filter((tool) => !isAppOnlyTool(tool))
      .map((tool) => ({ ...tool, name: names.toProvider(tool.name) }));
  switch (platform) {
    case 'openai':
      return tools.map((tool): OpenAITool => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: sanitizeSchemaForOpenAI(tool.inputSchema as Record<string, unknown>),
          strict: fitsOpenAIStrictMode(tool.inputSchema),
        },
      }));

    case 'claude':
      return tools.map((tool): ClaudeTool => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema as Record<string, unknown>,
      }));

    case 'langchain':
      return tools.map((tool): LangChainTool => ({
        name: tool.name,
        description: tool.description ?? `Execute ${tool.name}`,
        schema: tool.inputSchema as Record<string, unknown>,
      }));

    case 'vercel-ai': {
      // Null prototype: the keys are tool names, so a tool called `__proto__`
      // would otherwise re-parent this object mid-build.
      const result: VercelAITools = Object.create(null) as VercelAITools;
      for (const tool of tools) {
        result[tool.name] = {
          description: tool.description ?? `Execute ${tool.name}`,
          parameters: tool.inputSchema as Record<string, unknown>,
        };
      }
      return result;
    }

    default:
      return tools;
  }
}

/**
 * The two-way map between the MCP names of `tools` and the names `platform` gets: the names themselves for `raw`,
 * names the provider's function-name rule accepts for the others. With `earlier`, the names it gave keep their tools.
 */
export function providerToolNamesFor(
  tools: Pick<McpTool, 'name'>[],
  platform: LLMPlatform,
  earlier?: ProviderToolNames,
): ProviderToolNames {
  if (platform === 'raw') return { toProvider: (name) => name, toMcp: (name) => name, assigned: new Map() };
  return mapProviderToolNames(
    tools.map((tool) => tool.name),
    earlier,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Result Formatting
// ─────────────────────────────────────────────────────────────────────────────

/** The text parts of a result, joined by new lines; empty when it has none. */
function textOf(result: CallToolResult): string {
  return (result.content ?? [])
    .filter((content): content is TextContent => content.type === 'text')
    .map((content) => content.text)
    .join('\n');
}

/** A text as the JSON value it holds, else the text itself. */
function jsonValueOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Format a successful MCP `CallToolResult` for an LLM platform, one shape per platform:
 * - `openai`, `langchain`: a `string`, what their tool messages take: the result's text parts joined by new lines,
 *   as the tool sent them (a JSON text stays a JSON string, never parsed).
 * - `vercel-ai`: one JSON value: the result's `structuredContent` when it has one, else its text parsed as JSON when
 *   it is JSON (`'{"a":1}'` is `{ a: 1 }`, `'{"text":"hi"}'` is `{ text: 'hi' }`), else the text.
 * - `claude`: the result's `content` blocks.
 * - `raw`: the whole result.
 *
 * @param result - MCP tool result from callTool()
 * @param platform - Target LLM platform
 * @returns Result formatted for the platform
 */
export function formatResultForPlatform(result: CallToolResult, platform: LLMPlatform): FormattedToolResult {
  switch (platform) {
    case 'openai':
    case 'langchain':
      return textOf(result);
    case 'vercel-ai':
      return (result.structuredContent ?? jsonValueOf(textOf(result))) as FormattedToolResult;
    case 'claude':
      return result.content;
    default:
      return result;
  }
}
