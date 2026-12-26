import 'reflect-metadata';

import { type ConcurrencyConfigInput, type RateLimitConfigInput, type TimeoutConfigInput } from '@frontmcp/guard';
import type z from '@frontmcp/lazy-zod';

import { parsePackageSpecifier } from '../../esm-loader/package-specifier';
import {
  type EntrySchema,
  type InferEntrySchema,
  type JsonSchemaObject,
  type StandardSchemaV1,
  type TypedJsonSchema,
} from '../../schema/entry-schema.types';
import { type AgentContext } from '../interfaces';
import {
  frontMcpAgentMetadataSchema,
  type AgentMetadata,
  type EsmOptions,
  type RemoteOptions,
  type ToolInputType,
  type ToolOutputType,
} from '../metadata';
// ═══════════════════════════════════════════════════════════════════
// STATIC METHODS: Agent.esm() and Agent.remote()
// ═══════════════════════════════════════════════════════════════════

import { AgentKind, type AgentEsmTargetRecord, type AgentRemoteRecord } from '../records/agent.record';
import { extendedAgentMetadata, FrontMcpAgentTokens } from '../tokens';
import { PARSE_ONCE } from '../utils/parse-once';
import { validateRemoteUrl } from '../utils/validate-remote-url';
import { markHooksShared } from './class-hooks';

// Forward reference - AgentContext will be defined in agent.interface.ts
type AgentContextBase = { execute: (...args: any[]) => any };

/**
 * Class decorator that marks a class as an FrontMCP Agent and provides metadata.
 *
 * @example
 * ```typescript
 * @Agent({
 *   name: 'research-agent',
 *   description: 'Researches topics and compiles reports',
 *   llm: { provider: 'openai', model: 'gpt-4-turbo', apiKey: { env: 'OPENAI_API_KEY' } },
 *   tools: [WebSearchTool, SummarizeTool],
 * })
 * export default class ResearchAgent extends AgentContext { ... }
 * ```
 */
function FrontMcpAgent<
  InSchema extends ToolInputType = ToolInputType,
  OutSchema extends ToolOutputType = ToolOutputType,
>(providedMetadata: AgentMetadata<InSchema, OutSchema>): ClassDecorator {
  return (target: any) => {
    const metadata = frontMcpAgentMetadataSchema.parse(providedMetadata, PARSE_ONCE);
    Reflect.defineMetadata(FrontMcpAgentTokens.type, true, target);
    markHooksShared(target);
    const extended: Record<string, unknown> = {};
    for (const property in metadata) {
      if (FrontMcpAgentTokens[property as keyof typeof FrontMcpAgentTokens]) {
        Reflect.defineMetadata(
          FrontMcpAgentTokens[property as keyof typeof FrontMcpAgentTokens],
          (metadata as Record<string, unknown>)[property],
          target,
        );
      } else {
        extended[property] = (metadata as Record<string, unknown>)[property];
      }
    }
    Reflect.defineMetadata(extendedAgentMetadata, extended, target);
  };
}

/**
 * Handler type for function-based agents.
 */
export type FrontMcpAgentExecuteHandler<
  InSchema extends ToolInputType,
  OutSchema extends ToolOutputType,
  In = AgentInputOf<{ inputSchema: InSchema }>,
  Out = AgentOutputOf<{ outputSchema: OutSchema }>,
> = (input: In, ctx: AgentContextBase) => Out | Promise<Out>;

/**
 * Return type for function-based agents created with agent().
 * Contains the handler function and agent metadata symbols.
 */
export type FrontMcpAgentFunction<
  InSchema extends ToolInputType = ToolInputType,
  OutSchema extends ToolOutputType = ToolOutputType,
> = (() => FrontMcpAgentExecuteHandler<InSchema, OutSchema>) & {
  [FrontMcpAgentTokens.type]: 'function-agent';
  [FrontMcpAgentTokens.metadata]: AgentMetadata<InSchema, OutSchema>;
};

/**
 * Function decorator that creates an agent from a handler function.
 *
 * @example
 * ```typescript
 * const researchAgent = agent({
 *   name: 'research-agent',
 *   inputSchema: { topic: z.string() },
 *   llm: { provider: 'openai', model: 'gpt-4-turbo', apiKey: { env: 'OPENAI_API_KEY' } },
 * })((input, ctx) => {
 *   // Agent implementation
 *   return { result: 'done' };
 * });
 * ```
 */
function frontMcpAgent<
  T extends AgentMetadata<InSchema, OutSchema>,
  InSchema extends ToolInputType = T['inputSchema'] extends ToolInputType ? T['inputSchema'] : ToolInputType,
  OutSchema extends ToolOutputType = T['outputSchema'],
>(
  providedMetadata: T,
): (handler: FrontMcpAgentExecuteHandler<InSchema, OutSchema>) => FrontMcpAgentFunction<InSchema, OutSchema> {
  return (execute) => {
    const metadata = frontMcpAgentMetadataSchema.parse(providedMetadata, PARSE_ONCE);
    const agentFunction = function () {
      return execute;
    } as FrontMcpAgentFunction<InSchema, OutSchema>;
    Object.assign(agentFunction, {
      [FrontMcpAgentTokens.type]: 'function-agent',
      [FrontMcpAgentTokens.metadata]: metadata,
    });
    return agentFunction;
  };
}

function agentEsm(specifier: string, targetName: string, options?: EsmOptions<AgentMetadata>): AgentEsmTargetRecord {
  const parsed = parsePackageSpecifier(specifier);
  return {
    kind: AgentKind.ESM,
    provide: Symbol(`esm-agent:${parsed.fullName}:${targetName}`),
    specifier: parsed,
    targetName,
    options,
    metadata: {
      name: targetName,
      description: `Agent "${targetName}" from ${parsed.fullName}`,
      // Minimal placeholder - full metadata comes from the loaded class
      llm: { adapter: 'placeholder' } as unknown as AgentMetadata['llm'],
      ...options?.metadata,
    },
  };
}

function agentRemote(url: string, targetName: string, options?: RemoteOptions<AgentMetadata>): AgentRemoteRecord {
  validateRemoteUrl(url);
  return {
    kind: AgentKind.REMOTE,
    provide: Symbol(`remote-agent:${url}:${targetName}`),
    url,
    targetName,
    transportOptions: options?.transportOptions,
    remoteAuth: options?.remoteAuth,
    metadata: {
      name: targetName,
      description: `Remote agent "${targetName}" from ${url}`,
      // Minimal placeholder - full metadata comes from the remote server
      llm: { adapter: 'placeholder' } as unknown as AgentMetadata['llm'],
      ...options?.metadata,
    },
  };
}

Object.assign(FrontMcpAgent, {
  esm: agentEsm,
  remote: agentRemote,
});

// ============================================================================
// Type Inference Helpers
// ============================================================================

/**
 * This is a modified version following the tool decorator pattern.
 * Provides type inference for agent input/output schemas.
 */

// ---------- zod helpers ----------
type __Shape = EntrySchema;

/**
 * Infers the input type from an agent's inputSchema.
 */
export type AgentInputOf<Opt> = Opt extends { inputSchema: infer I }
  ? unknown extends InferEntrySchema<I>
    ? Record<string, unknown>
    : InferEntrySchema<I>
  : never;

// ---------- output inference helpers ----------

/**
 * Helper to infer the return type from any Zod schema.
 */
type __InferZod<S> = S extends z.ZodType ? z.infer<S> : S extends z.ZodRawShape ? z.infer<z.ZodObject<S>> : never;

/**
 * Infers the output type from a single schema definition.
 */
type __InferFromSingleSchema<S> = S extends 'string'
  ? string
  : S extends 'number'
    ? number
    : S extends 'boolean'
      ? boolean
      : S extends 'date'
        ? Date
        : S extends z.ZodType | z.ZodRawShape
          ? __InferZod<S>
          : S extends StandardSchemaV1 | TypedJsonSchema<unknown>
            ? InferEntrySchema<S>
            : any;

/**
 * Infers a tuple/array of output types from an array of schemas.
 */
type __InferFromArraySchema<A> = A extends readonly any[] ? { [K in keyof A]: __InferFromSingleSchema<A[K]> } : never;

/**
 * Main output type inference for agents.
 * Handles single schemas, arrays of schemas, or no schema.
 */
export type AgentOutputOf<Opt> = Opt extends { outputSchema: infer O }
  ? O extends readonly any[]
    ? __InferFromArraySchema<O>
    : __InferFromSingleSchema<O>
  : any;

// ============================================================================
// Module Augmentation for Strict Type Checking
// ============================================================================

// ---------- ctor & reflection ----------
type __Ctor = (new (...a: any[]) => any) | (abstract new (...a: any[]) => any);
type __A<C extends __Ctor> = C extends new (...a: infer A) => any
  ? A
  : C extends abstract new (...a: infer A) => any
    ? A
    : never;
type __R<C extends __Ctor> = C extends new (...a: any[]) => infer R
  ? R
  : C extends abstract new (...a: any[]) => infer R
    ? R
    : never;
type __ExecParams<C extends __Ctor> = __R<C> extends { execute: (...args: infer P) => unknown } ? P : never;
type __HasNoParam<C extends __Ctor> = [__ExecParams<C>] extends [readonly []] ? true : false;
type __Param<C extends __Ctor> = __ExecParams<C> extends readonly [infer P, ...unknown[]] ? P : never;
type __Return<C extends __Ctor> = __R<C> extends { execute: (...a: any) => infer R } ? R : never;
type __Unwrap<T> = T extends Promise<infer U> ? U : T;
type __IsAny<T> = 0 extends 1 & T ? true : false;

// ---------- friendly branded errors ----------

// Check if param is the base class default (indicates no override, using default execute())
type __IsBaseClassDefault<P> =
  P extends Record<string, unknown>
    ? Record<string, unknown> extends P
      ? true // P is exactly Record<string, unknown> - no override
      : false
    : false;

// execute param must exactly match In (and not be any), or be the base class default
type __MustParam<C extends __Ctor, In> =
  __IsAny<In> extends true
    ? unknown
    : __IsAny<__Param<C>> extends true
      ? { 'execute() parameter error': "Parameter type must not be 'any'."; expected_input_type: In }
      : __HasNoParam<C> extends true
        ? In extends Record<string, never>
          ? unknown
          : {
              'execute() parameter error': 'execute() requires a parameter matching the input schema.';
              expected_input_type: In;
            }
        : __IsBaseClassDefault<__Param<C>> extends true
          ? unknown // Allow base class default - user is using default execute()
          : __Param<C> extends In
            ? In extends __Param<C>
              ? unknown
              : {
                  'execute() parameter error': 'Parameter type is too wide. It must exactly match the input schema.';
                  expected_input_type: In;
                  actual_parameter_type: __Param<C>;
                }
            : {
                'execute() parameter error': 'Parameter type does not match the input schema.';
                expected_input_type: In;
                actual_parameter_type: __Param<C>;
              };

// execute return must be Out or Promise<Out>
// Note: unlike Tool/Job, Agent classes often inherit AgentContext's default execute()
// which returns any. This is intentional — the Agent framework validates output at runtime.
// Therefore we do NOT reject any return types here.
type __MustReturn<C extends __Ctor, Out> =
  __IsAny<Out> extends true
    ? unknown
    : __Unwrap<__Return<C>> extends Out
      ? unknown
      : {
          'execute() return type error': "The method's return type is not assignable to the expected output schema type.";
          expected_output_type: Out;
          'actual_return_type (unwrapped)': __Unwrap<__Return<C>>;
        };

// Must extend AgentContext
type __MustExtendCtx<C extends __Ctor> =
  __R<C> extends AgentContext ? unknown : { 'Agent class error': 'Class must extend AgentContext' };

// Rewrapped constructor with updated AgentContext generic params
type __Rewrap<C extends __Ctor, In, Out> = C extends abstract new (...a: __A<C>) => __R<C>
  ? C & (abstract new (...a: __A<C>) => AgentContextBase & __R<C>)
  : C extends new (...a: __A<C>) => __R<C>
    ? C & (new (...a: __A<C>) => AgentContextBase & __R<C>)
    : never;

// Output schema constraint types
type __PrimitiveOutputType =
  'string' | 'number' | 'date' | 'boolean' | z.ZodString | z.ZodNumber | z.ZodBoolean | z.ZodBigInt | z.ZodDate;
type __StructuredOutputType =
  | z.ZodRawShape
  | z.ZodObject<any>
  | z.ZodArray<z.ZodType>
  | z.ZodUnion<[z.ZodObject<any>, ...z.ZodObject<any>[]]>
  | z.ZodDiscriminatedUnion<[z.ZodObject<any>, ...z.ZodObject<any>[]]>
  | StandardSchemaV1
  | JsonSchemaObject;

type __AgentSingleOutputType = __PrimitiveOutputType | __StructuredOutputType;
type __OutputSchema = __AgentSingleOutputType | __AgentSingleOutputType[];

/**
 * Agent metadata options with permissive guard config types for IDE IntelliSense.
 *
 * Guard fields (concurrency, rateLimit, timeout) use auto-generated Input types
 * where all fields are optional. Required fields are validated at runtime by Zod.
 * @see schemas.generated.ts in @frontmcp/guard
 *
 * These fields are `Omit`-ed from {@link AgentMetadata} and re-declared with the
 * permissive `*Input` types. The re-declarations carry their own JSDoc so editor
 * hover docs work on them (the base field docs do not survive `Omit`) — #452.
 */
export type AgentMetadataOptions<I extends __Shape, O extends __OutputSchema> = Omit<
  AgentMetadata<I, O>,
  'concurrency' | 'rateLimit' | 'timeout'
> & {
  /**
   * Concurrency control for this agent — caps the number of simultaneous executions.
   *
   * @example
   * ```typescript
   * @Agent({ name: 'researcher', inputSchema: { topic: z.string() }, concurrency: { maxConcurrent: 2 } })
   * ```
   */
  concurrency?: ConcurrencyConfigInput;

  /**
   * Rate limiting for this agent — how many invocations are allowed within a time window.
   *
   * @example
   * ```typescript
   * @Agent({
   *   name: 'researcher',
   *   inputSchema: { topic: z.string() },
   *   rateLimit: { maxRequests: 20, windowMs: 60_000 },
   * })
   * ```
   */
  rateLimit?: RateLimitConfigInput;

  /**
   * Timeout for this agent's execution — wraps the execute stage with a deadline.
   *
   * @example
   * ```typescript
   * @Agent({ name: 'researcher', inputSchema: { topic: z.string() }, timeout: { executeMs: 120_000 } })
   * ```
   */
  timeout?: TimeoutConfigInput;
};

type AgentDecorator = {
  // outputSchema provided: execute() must return the declared output
  <I extends __Shape, O extends __OutputSchema>(
    opts: AgentMetadataOptions<I, O> & { outputSchema: O },
  ): <C extends __Ctor>(
    cls: C &
      __MustExtendCtx<C> &
      __MustParam<C, AgentInputOf<{ inputSchema: I }>> &
      __MustReturn<C, AgentOutputOf<{ outputSchema: O }>>,
  ) => __Rewrap<C, AgentInputOf<{ inputSchema: I }>, AgentOutputOf<{ outputSchema: O }>>;

  // outputSchema not provided: execute() can return any
  <I extends __Shape>(
    opts: AgentMetadataOptions<I, any> & { outputSchema?: never },
  ): <C extends __Ctor>(
    cls: C & __MustExtendCtx<C> & __MustParam<C, AgentInputOf<{ inputSchema: I }>> & __MustReturn<C, AgentOutputOf<{}>>,
  ) => __Rewrap<C, AgentInputOf<{ inputSchema: I }>, AgentOutputOf<{}>>;

  /** Startup refuses it (`ExternalEntryNotSupportedError`); per-entry loading covers tools, resources, prompts. */
  esm: typeof agentEsm;
  /** Startup refuses it (`ExternalEntryNotSupportedError`); per-entry loading covers tools, resources, prompts. */
  remote: typeof agentRemote;
};

const Agent = FrontMcpAgent as unknown as AgentDecorator;

export { FrontMcpAgent, Agent, frontMcpAgent, frontMcpAgent as agent };
