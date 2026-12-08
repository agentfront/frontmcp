import { internalZ as z } from '@frontmcp/lazy-zod';
import { IconSchema, type Icon } from '@frontmcp/protocol';
import { entryAvailabilitySchema, type EntryAvailability } from '@frontmcp/utils';

import type { EntrySchema, JsonSchemaObject } from '../../schema/entry-schema.types';
import { type RawZodShape } from '../types';
import { enabledOptionSchema, type EnabledOption } from './enabled.metadata';

declare global {
  /**
   * Declarative metadata extends to McpPrompt decorator.
   */
  export interface ExtendFrontMcpPromptMetadata {}
}

interface PromptArgument {
  /**
   * The name of the argument.
   */
  name: string;
  /**
   * A human-readable description of the argument.
   */
  description?: string;
  /**
   * Whether this argument must be provided.
   */
  required?: boolean;
}

const promptArgumentSchema = z
  .object({
    /**
     * The name of the argument.
     */
    name: z.string(),
    /**
     * A human-readable description of the argument.
     */
    description: z.optional(z.string()),
    /**
     * Whether this argument must be provided.
     */
    required: z.optional(z.boolean()),
  })
  .passthrough();

/**
 * A known resource that the server is capable of reading.
 */
export interface FrontMcpPromptMetadata extends ExtendFrontMcpPromptMetadata {
  /** Intended for programmatic or logical use, but used as a display name in past specs or fallback */
  name: string;
  /**
   * Intended for UI and end-user contexts — optimized to be human-readable and easily understood,
   * even by those unfamiliar with domain-specific terminology.
   *
   * If not provided, the name should be used for display (except for Tool,
   * where `annotations.title` should be given precedence over using `name`,
   * if present).
   */
  title?: string;

  /**
   * A description of what this resource represents.
   *
   * Clients can use this to improve the LLM's understanding of available resources. It can be thought of as a "hint" to the model.
   */
  description?: string;

  /**
   * A list of arguments to use for templating the prompt. Leave it out when `argsSchema` declares them.
   */
  arguments?: PromptArgument[];

  /**
   * The prompt's arguments as a schema (#1841): a Zod raw shape or schema, any Standard Schema (Valibot, ArkType, ...),
   * a TypeBox schema or a plain JSON Schema object, describing an object. `prompts/list` lists its properties as the
   * prompt's arguments (name, description, required), and `prompts/get` validates the arguments with it, so `execute()`
   * gets the value it gives. MCP sends every argument as a string: a field that wants another type coerces it.
   */
  argsSchema?: EntrySchema;

  /** The JSON Schema `argsSchema` is listed from, for a Standard Schema that gives none itself. */
  argsJsonSchema?: JsonSchemaObject;

  /**
   * A list of icons that can be used to represent this resource template.
   */
  icons?: Icon[];

  /**
   * Environment availability constraint.
   * When set, the prompt is only discoverable and usable in matching environments.
   */
  availableWhen?: EntryAvailability;

  /**
   * Whether the prompt is on: a boolean, or an `EnabledSource` such as `fileSignal(path, key)` that can change
   * while sessions are live. A prompt that is off is left out of `prompts/list`, and `prompts/get` refuses it with
   * `FEATURE_OFF` and a remedy. When a source changes, connected clients get `notifications/prompts/list_changed`.
   */
  enabled?: EnabledOption;
}

export const frontMcpPromptMetadataSchema = z
  .object({
    name: z.string().min(1),
    title: z.string().optional(),
    description: z.string().optional(),
    arguments: z.array(promptArgumentSchema).optional(),
    argsSchema: z.instanceof(Object).optional(),
    argsJsonSchema: z.record(z.string(), z.unknown()).optional(),
    icons: z.array(IconSchema).optional(),
    availableWhen: entryAvailabilitySchema.optional(),
    enabled: enabledOptionSchema.optional(),
  } satisfies RawZodShape<FrontMcpPromptMetadata, ExtendFrontMcpPromptMetadata>)
  .passthrough();

export { FrontMcpPromptMetadata as PromptMetadata };
