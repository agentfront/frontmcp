import { type FuncType, type Token, type Type } from '@frontmcp/di';
import {
  concurrencyConfigSchema,
  rateLimitConfigSchema,
  timeoutConfigSchema,
  type ConcurrencyConfig,
  type RateLimitConfig,
  type TimeoutConfig,
} from '@frontmcp/guard';
import { internalZ as z } from '@frontmcp/lazy-zod';
import { entryAvailabilitySchema, type EntryAvailability } from '@frontmcp/utils';

import { type JsonSchemaObject } from '../../schema/entry-schema.types';
import { type AdapterType } from '../interfaces/adapter.interface';
import { type PluginType } from '../interfaces/plugin.interface';
import { type PromptType } from '../interfaces/prompt.interface';
import { type ProviderType } from '../interfaces/provider.interface';
import { type ResourceType } from '../interfaces/resource.interface';
import { type ToolType } from '../interfaces/tool.interface';
import { type AgentEsmTargetRecord, type AgentRemoteRecord } from '../records/agent.record';
import {
  annotatedFrontMcpAdaptersSchema,
  annotatedFrontMcpAgentsSchema,
  annotatedFrontMcpPluginsSchema,
  annotatedFrontMcpPromptsSchema,
  annotatedFrontMcpProvidersSchema,
  annotatedFrontMcpResourcesSchema,
  annotatedFrontMcpToolsSchema,
} from '../schemas';
import { type RawZodShape } from '../types';
import { type ToolInputType, type ToolOutputType } from './tool.metadata';

/**
 * Agent type definition (class or factory function).
 * Used in app/plugin metadata for defining agents.
 */
export type AgentType<T = unknown> = Type<T> | FuncType<T> | string | AgentEsmTargetRecord | AgentRemoteRecord;

declare global {
  /**
   * Declarative metadata extends to the McpAgent decorator.
   * Extends ExtendFrontMcpToolMetadata so agents can use plugin metadata
   * options (e.g., cache, codecall) since agents are exposed as tools.
   * Uses interface for declaration merging support.
   */
  interface ExtendFrontMcpAgentMetadata extends ExtendFrontMcpToolMetadata {}
}

// ============================================================================
// LLM Adapter Configuration Types
// ============================================================================

/**
 * Supported LLM providers for the built-in adapter shorthand.
 */
export type AgentLlmProviderType = 'openai' | 'anthropic';

/**
 * Fallback configuration for withConfig.
 * - string[] = custom fallback paths to try in order
 * - false = disable fallbacks (direct lookup only)
 * - undefined = use auto-fallbacks based on entity context (default)
 */
export type WithConfigFallbacks = string[] | false;

/**
 * Options for withConfig factory function.
 */
export interface WithConfigOptions<T = string> {
  /**
   * Optional transform function to convert the raw config value.
   */
  transform?: (value: unknown) => T;

  /**
   * Fallback paths to try if configPath not found.
   * - undefined: auto-generate based on entity context (default)
   * - string[]: use these specific paths in order
   * - false: no fallbacks, direct lookup only
   */
  fallbacks?: WithConfigFallbacks;
}

/**
 * Helper type for resolving configuration from app config paths.
 * Supports automatic fallback resolution based on entity context.
 *
 * @example
 * ```typescript
 * // Auto-fallback: agents.my-agent.openaiKey → agents.openaiKey → openaiKey
 * withConfig('openaiKey')
 *
 * // Custom fallbacks
 * withConfig('apiKey', { fallbacks: ['custom.path', 'default.apiKey'] })
 *
 * // Direct lookup only (no fallbacks)
 * withConfig('specificKey', { fallbacks: false })
 * ```
 */
export interface WithConfig<T = string> {
  /**
   * Dot-notation path to resolve from app configuration.
   * @example 'llm.openai.apiKey' or 'agents.research.model'
   */
  configPath: string;

  /**
   * Optional transform function to convert the raw config value.
   */
  transform?: (value: unknown) => T;

  /**
   * Fallback paths to try if configPath not found.
   * - undefined: auto-generate based on entity context (default)
   * - string[]: use these specific paths in order
   * - false: no fallbacks, direct lookup only
   */
  fallbacks?: WithConfigFallbacks;
}

/**
 * Factory function to create a WithConfig reference.
 *
 * @example
 * ```typescript
 * // Basic usage - auto-fallback based on entity context
 * apiKey: withConfig('openaiKey')
 *
 * // With transform
 * port: withConfig('dbPort', { transform: (v) => parseInt(v as string, 10) })
 *
 * // Custom fallbacks
 * apiKey: withConfig('key', { fallbacks: ['custom.key', 'default.key'] })
 *
 * // Disable fallbacks
 * apiKey: withConfig('exactPath.key', { fallbacks: false })
 * ```
 */
export function withConfig<T = string>(
  configPath: string,
  options?: WithConfigOptions<T> | ((value: unknown) => T),
): WithConfig<T> {
  // Support legacy signature: withConfig(path, transform)
  if (typeof options === 'function') {
    return { configPath, transform: options };
  }

  return {
    configPath,
    transform: options?.transform,
    fallbacks: options?.fallbacks,
  };
}

/**
 * API key configuration - supports direct string, environment variable, or config path.
 */
export type AgentApiKeyConfig = string | { env: string } | WithConfig<string>;

/**
 * Built-in provider shorthand configuration.
 * Use this for quick setup with standard LLM providers.
 * The SDK will auto-create the appropriate adapter.
 */
export interface AgentLlmBuiltinConfig {
  /**
   * LLM provider to use.
   */
  provider: AgentLlmProviderType;

  /**
   * Model identifier (e.g., 'gpt-4-turbo', 'claude-3-opus').
   */
  model: string | WithConfig;

  /**
   * API key for the LLM provider.
   */
  apiKey: AgentApiKeyConfig;

  /**
   * Optional base URL for custom/self-hosted endpoints.
   */
  baseUrl?: string | WithConfig;

  /**
   * Default temperature for generations (0-2).
   */
  temperature?: number;

  /**
   * Maximum tokens for responses.
   */
  maxTokens?: number;

  /**
   * Anthropic only: support models that think. Keep each reply's thinking blocks and send them back
   * with the tool results, and when a request is refused because of `temperature`, send it again
   * without it. `false` turns both off, as 1.x did by default (BC2-049). See
   * `AnthropicAdapterOptions.keepThinking`.
   * @default true
   */
  keepThinking?: boolean;
}

/**
 * Interface for LLM adapter (local type for use in metadata).
 * Full interface with same name defined in llm-adapter.interface.ts
 * This is intentionally a separate type to avoid circular dependencies.
 */
interface AgentLlmAdapterLocal {
  completion(prompt: unknown, tools?: unknown[], options?: unknown): Promise<unknown>;
  streamCompletion?(prompt: unknown, tools?: unknown[], options?: unknown): AsyncGenerator<unknown>;
}

/**
 * Direct adapter instance or factory configuration.
 * Use this for custom LLM integrations or complex setups.
 */
export interface AgentLlmAdapterConfig {
  /**
   * Direct adapter instance or factory function.
   * Factory receives ProviderRegistry for dependency injection.
   */
  adapter: AgentLlmAdapterLocal | ((providers: unknown) => AgentLlmAdapterLocal);
}

/**
 * Combined LLM configuration type.
 * Supports built-in adapters, custom adapters, or DI token injection.
 *
 * Note: AgentLlmAdapter is defined in llm-adapter.interface.ts
 * Use Token<any> here to avoid circular dependency; runtime validation
 * will check the adapter instance.
 */
export type AgentLlmConfig = AgentLlmBuiltinConfig | AgentLlmAdapterConfig | Token<unknown>; // Token for DI injection (AgentLlmAdapter)

// ============================================================================
// Swarm Configuration
// ============================================================================

/**
 * Configuration for agent swarm capabilities (agent-to-agent communication).
 */
export interface AgentSwarmConfig {
  /**
   * Whether this agent can see and invoke the other agents of its scope: its model is offered each
   * one it sees as an `invoke_<agent>` tool, `this.invokeAgent(id, input)` calls them, and so does
   * `this.callTool('invoke_<agent>')` in one of the agent's own tools.
   * @default false (agents are isolated by default)
   */
  canSeeOtherAgents?: boolean;

  /**
   * Explicit whitelist of agent IDs this agent can see.
   * If undefined and canSeeOtherAgents=true, sees all registered agents.
   */
  visibleAgents?: string[];

  /**
   * Whether this agent is visible to other agents.
   * @default true (agents are discoverable unless hidden)
   */
  isVisible?: boolean;

  /**
   * How many agent-to-agent calls deep a chain this agent runs in may go (prevents infinite loops):
   * the call an agent makes from a client's call is call 1. With several agents in the chain, the
   * smallest of their `maxCallDepth` applies; a deeper call fails with `AgentCallDepthExceededError`.
   * It counts calls, not agents: with the default of 3, a chain of four agents runs. Applies to agents
   * without `swarm` too.
   * @default 3
   */
  maxCallDepth?: number;
}

// ============================================================================
// Execution Configuration
// ============================================================================

/**
 * Configuration for agent execution behavior.
 */
export interface AgentExecutionConfig {
  /**
   * Maximum execution time of the model loop in milliseconds. When it passes, the call fails with
   * `AgentTimeoutError` (`AGENT_TIMEOUT`), the model request in progress is aborted (its adapter
   * receives `options.signal`), and no model request or tool call starts after it.
   * @default 120000 (2 minutes)
   */
  timeout?: number;

  /**
   * Maximum iterations for the agent loop. A model that still asks for tools after them fails the call
   * with `AgentLoopExceededError` (`AGENT_LOOP_EXCEEDED`).
   * @default 10
   */
  maxIterations?: number;

  /**
   * Stream the model's text to the client as it is generated.
   *
   * When the request carries a progress token (`_meta.progressToken`), each chunk of the model's text
   * is sent as a `notifications/progress` on that token as it arrives: `progress` counts the chunks
   * (1, 2, 3, ...), `message` holds the chunk, and `total` is left out. The text the model writes before
   * it calls tools is streamed too; tool calls run as in any run. The call's result is the same as
   * without streaming, and an `outputSchema` validates it once the run completes.
   *
   * A request without a progress token runs unstreamed, as does an agent whose LLM adapter has no
   * `streamCompletion()` (unless the agent class overrides `streamCompletion()`), or whose class
   * overrides `completion()` but not `streamCompletion()`. In a streamed run, `enableAutoProgress`
   * sends no progress notifications (its log messages still go out): the progress token carries the text.
   * @default false
   */
  enableStreaming?: boolean;

  /**
   * Send a log message for each tool call of the model (`Calling tool: <name>`, and on failure
   * `Tool <name> failed: <message>` with the error's public message only), and allow
   * `enableAutoProgress`.
   * @default true
   */
  enableNotifications?: boolean;

  /**
   * The least time in milliseconds between two automatic progress notifications (`enableAutoProgress`):
   * an update that comes sooner is skipped, except the last one, which is always sent. Calls to
   * `this.progress()` are not affected.
   * @default 1000
   */
  notificationInterval?: number;

  /**
   * Also offer the agent's model the tools of the scope the agent is registered in (its server's
   * tools, or its parent agent's for a nested agent), other than agents (`swarm` decides which
   * agents it can call) and tools for an MCP Apps page only (`_meta.ui.visibility: ['app']`). They
   * run through that scope's `tools:call-tool` flow, with the hooks and gates that apply there. Only tools whose `availableWhen.surface` offers them to agents are
   * offered, and the agent's own tools win a name clash. The agent's own tools may call them with
   * `this.callTool()` too: the tool the model is offered under that name, through the same flow, as the model's own
   * call (agent surface, same caller), so their authorities, `publicAccess` and consent apply.
   * @default false (the model is offered the agent's own tools only, which call only each other)
   */
  inheritParentTools?: boolean;

  /**
   * Whether to execute tools through the call-tool flow (with plugins, hooks, authorization).
   * When true, tool calls go through the full MCP flow with all middleware.
   * When false, tools are executed directly for performance-critical scenarios.
   * @default true
   */
  useToolFlow?: boolean;

  /**
   * Whether the agent's own tools also get the hooks of the plugins installed on the agent's app
   * and on the server (cache, audit, approval, ...), besides those of the plugins installed on the
   * agent (`plugins`). A plugin installed both on the agent and above it runs once, as installed on
   * the agent. The agent itself (its `invoke_<agent>` tool) always runs those plugins.
   * @default false
   */
  inheritPlugins?: boolean;

  /**
   * Whether to automatically send progress notifications during agent execution.
   * When true, the agent sends notifications about LLM calls, tool executions,
   * and completion status via `notifications/progress` and `notifications/message`.
   * The last update is `Agent completed`, or `Agent failed: <public message>` whatever ends the run
   * (the timeout, a model error, `maxIterations`).
   * Requires `enableNotifications` to also be true. A run that streams its text
   * (`enableStreaming`) sends no automatic `notifications/progress`, only the log messages.
   * @default false (opt-in feature)
   */
  enableAutoProgress?: boolean;
}

// ============================================================================
// Export Configuration
// ============================================================================

/**
 * Configuration for exporting agent resources/prompts/providers to the parent scope (the server's,
 * or the parent agent's for a nested agent). Each must be one of the agent's own; the server refuses
 * to start otherwise.
 */
export interface AgentExportsConfig {
  /**
   * Resources to export: they are listed (`resources/list`) and read like the scope's own.
   * Use '*' to export all resources.
   */
  resources?: ResourceType[] | '*';

  /**
   * Prompts to export: they are listed (`prompts/list`) and got like the scope's own.
   * Use '*' to export all prompts.
   */
  prompts?: PromptType[] | '*';

  /**
   * Providers to export: the entries of the agent's app (or parent agent) can inject them.
   */
  providers?: ProviderType[];
}

// ============================================================================
// Agent Metadata Interface
// ============================================================================

/**
 * Declarative metadata describing an autonomous Agent in FrontMCP.
 *
 * Agents are self-contained units with their own LLM provider, isolated scope
 * (tools, resources, prompts, providers, hooks), and the ability to be invoked
 * as tools by other agents or the parent app.
 *
 * @example
 * ```typescript
 * @Agent({
 *   name: 'research-agent',
 *   description: 'Researches topics and compiles reports',
 *   systemInstructions: 'You are a research assistant...',
 *   llm: {
 *     provider: 'openai',
 *     model: 'gpt-4-turbo',
 *     apiKey: { env: 'OPENAI_API_KEY' },
 *   },
 *   tools: [WebSearchTool, SummarizeTool],
 *   swarm: { canSeeOtherAgents: true },
 * })
 * export default class ResearchAgent extends AgentContext { ... }
 * ```
 */
export interface AgentMetadata<
  InSchema extends ToolInputType = ToolInputType,
  OutSchema extends ToolOutputType = ToolOutputType,
> extends ExtendFrontMcpAgentMetadata {
  /**
   * Unique identifier for the agent.
   * Used for tool routing (invoke_<id>) and swarm discovery.
   * If omitted, derived from the class name or 'name' property.
   */
  id?: string;

  /**
   * Human-readable name of the agent.
   * This becomes the base for the tool name when the agent is exposed as a tool.
   */
  name: string;

  /**
   * Description of what the agent does.
   * Used in tool discovery and as context for LLM system instructions.
   */
  description?: string;

  /**
   * System instructions for the agent.
   * Defines the agent's persona, capabilities, and behavior.
   */
  systemInstructions?: string;

  /**
   * The agent's input (what triggers the agent): a Zod raw shape, any Standard Schema or a JSON Schema object.
   * Becomes the tool's inputSchema when agent is exposed as a tool.
   */
  inputSchema?: InSchema;

  /**
   * The JSON Schema the agent's tool lists for `inputSchema`, for a Standard Schema that gives none itself.
   */
  inputJsonSchema?: JsonSchemaObject;

  /**
   * The agent's output: an output literal, a Zod schema or raw shape, any other Standard Schema or a JSON Schema object.
   * Becomes the tool's outputSchema when agent is exposed as a tool.
   */
  outputSchema?: OutSchema;

  /**
   * The JSON Schema the agent's tool lists for `outputSchema`, for a Standard Schema that gives none itself.
   */
  outputJsonSchema?: JsonSchemaObject;

  /**
   * LLM configuration for the agent.
   * Supports built-in adapters, custom adapters, or DI token injection.
   */
  llm: AgentLlmConfig;

  // ---- Agent-scoped components (similar to plugin structure) ----

  /**
   * Agent-scoped providers (dependencies).
   */
  providers?: ProviderType[];

  /**
   * Agent-scoped plugins for additional capabilities.
   */
  plugins?: PluginType[];

  /**
   * Agent-scoped adapters for external integrations.
   */
  adapters?: AdapterType[];

  /**
   * Nested agents, private to this agent: its model is offered each one as an `invoke_<agent>` tool,
   * and `this.invokeAgent(id, input)` calls them. Clients are not offered them.
   */
  agents?: AgentType[];

  /**
   * Agent-scoped tools available to the agent's LLM.
   */
  tools?: ToolType[];

  /**
   * Agent-scoped resources. The agent's model reads them, exported or not, with the built-in
   * `list_resources` and `read_resource` tools, which run through the agent scope's
   * `resources:list-resources`, `resources:list-resource-templates` and `resources:read-resource` flows.
   * Clients see them only when exported (`exports.resources`). None of the agent's own tools may be
   * named `list_resources` or `read_resource`.
   */
  resources?: ResourceType[];

  /**
   * Agent-scoped prompts. The agent's model gets them, exported or not, with the built-in
   * `list_prompts` and `get_prompt` tools, which run through the agent scope's `prompts:list-prompts`
   * and `prompts:get-prompt` flows. Clients see them only when exported (`exports.prompts`). None of the
   * agent's own tools may be named `list_prompts` or `get_prompt`.
   */
  prompts?: PromptType[];

  // ---- Configuration options ----

  /**
   * Resources, prompts, and providers to export to parent scope.
   */
  exports?: AgentExportsConfig;

  /**
   * Swarm configuration for agent-to-agent communication.
   */
  swarm?: AgentSwarmConfig;

  /**
   * Execution configuration.
   */
  execution?: AgentExecutionConfig;

  /**
   * Tags for categorization and filtering.
   */
  tags?: string[];

  /**
   * Whether to hide this agent from discovery.
   * The agent can still be invoked by name if known.
   * @default false
   */
  hideFromDiscovery?: boolean;

  /**
   * Rate limiting configuration for this agent.
   */
  rateLimit?: RateLimitConfig;

  /**
   * Concurrency control configuration for this agent.
   */
  concurrency?: ConcurrencyConfig;

  /**
   * Timeout configuration for this agent's execution.
   */
  timeout?: TimeoutConfig;

  /**
   * Environment availability constraint.
   * When set, the agent is only discoverable and invocable in matching environments.
   *
   * @example Node.js only agent
   * ```typescript
   * @Agent({ name: 'deploy-agent', availableWhen: { runtime: ['node'] } })
   * ```
   */
  availableWhen?: EntryAvailability;
}

// ============================================================================
// Zod Schemas for Validation
// ============================================================================

const withConfigSchema = z.object({
  configPath: z.string().min(1),
  transform: z.function().optional(),
  fallbacks: z.union([z.array(z.string()), z.literal(false)]).optional(),
});

const apiKeyConfigSchema = z.union([z.string(), z.object({ env: z.string() }), withConfigSchema]);

const builtinAdapterConfigSchema = z.object({
  provider: z.enum(['openai', 'anthropic']),
  model: z.union([z.string(), withConfigSchema]),
  apiKey: apiKeyConfigSchema,
  baseUrl: z.union([z.string(), withConfigSchema]).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().positive().optional(),
  keepThinking: z.boolean().optional(),
});

const adapterConfigSchema = z.object({
  adapter: z.union([z.instanceof(Object), z.function()]),
});

const llmConfigSchema = z.union([
  builtinAdapterConfigSchema,
  adapterConfigSchema,
  z.custom<symbol>((v) => typeof v === 'symbol', { message: 'Must be a symbol token' }), // Token<AgentLlmAdapter>
  // A provider class used as its own token (`llm: MyAdapterProvider`); `isClass` from @frontmcp/di
  z.custom<Type>((v) => typeof v === 'function' && !!(v as { prototype?: unknown }).prototype, {
    message: 'Must be a class token',
  }),
  // Allow direct adapter instances (must have completion method)
  z.custom<AgentLlmAdapterLocal>(
    (v) =>
      typeof v === 'object' &&
      v !== null &&
      'completion' in v &&
      typeof (v as AgentLlmAdapterLocal).completion === 'function',
    { message: 'Must be an adapter instance with completion method' },
  ),
]);

const swarmConfigSchema = z.object({
  canSeeOtherAgents: z.boolean().optional().default(false),
  visibleAgents: z.array(z.string()).optional(),
  isVisible: z.boolean().optional().default(true),
  maxCallDepth: z.number().min(1).max(10).optional().default(3),
});

const executionConfigSchema = z.object({
  timeout: z.number().positive().optional().default(120000),
  maxIterations: z.number().min(1).max(100).optional().default(10),
  enableStreaming: z.boolean().optional().default(false),
  enableNotifications: z.boolean().optional().default(true),
  notificationInterval: z.number().positive().optional().default(1000),
  // Opt-in: the model is offered the agent's own tools only unless the agent asks for its scope's
  inheritParentTools: z.boolean().optional().default(false),
  useToolFlow: z.boolean().optional().default(true),
  // Default false: inner agent tools use agent's own plugins only.
  // The agent itself (as its invoke_<agent> tool) goes through parent scope's plugins.
  inheritPlugins: z.boolean().optional().default(false),
  // Opt-in: agents must explicitly enable auto progress notifications
  enableAutoProgress: z.boolean().optional().default(false),
});

// Strict: anything else (`exports: { tools }`, say) is refused instead of being dropped silently
const exportsConfigSchema = z
  .object({
    resources: z.union([z.array(z.any()), z.literal('*')]).optional(),
    prompts: z.union([z.array(z.any()), z.literal('*')]).optional(),
    providers: z.array(z.any()).optional(),
  })
  .strict();

/**
 * Zod schema for validating AgentMetadata at runtime.
 */
export const frontMcpAgentMetadataSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().min(1),
    description: z.string().optional(),
    systemInstructions: z.string().optional(),
    inputSchema: z.instanceof(Object).optional(),
    inputJsonSchema: z.record(z.string(), z.unknown()).optional(),
    outputSchema: z.any().optional(),
    outputJsonSchema: z.record(z.string(), z.unknown()).optional(),
    llm: llmConfigSchema,
    providers: z.array(annotatedFrontMcpProvidersSchema).optional(),
    plugins: z.array(annotatedFrontMcpPluginsSchema).optional(),
    adapters: z.array(annotatedFrontMcpAdaptersSchema).optional(),
    agents: z.array(annotatedFrontMcpAgentsSchema).optional(),
    tools: z.array(annotatedFrontMcpToolsSchema).optional(),
    resources: z.array(annotatedFrontMcpResourcesSchema).optional(),
    prompts: z.array(annotatedFrontMcpPromptsSchema).optional(),
    exports: exportsConfigSchema.optional(),
    swarm: swarmConfigSchema.optional(),
    execution: executionConfigSchema.optional(),
    tags: z.array(z.string().min(1)).optional(),
    hideFromDiscovery: z.boolean().optional().default(false),
    rateLimit: rateLimitConfigSchema.optional(),
    concurrency: concurrencyConfigSchema.optional(),
    timeout: timeoutConfigSchema.optional(),
    availableWhen: entryAvailabilitySchema.optional(),
  } satisfies RawZodShape<AgentMetadata, ExtendFrontMcpAgentMetadata>)
  .passthrough();
