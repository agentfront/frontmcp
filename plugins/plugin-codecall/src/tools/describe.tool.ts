// file: libs/plugins/src/codecall/tools/describe.tool.ts
import { toJSONSchema, z, ZodType, type JSONSchema } from '@frontmcp/lazy-zod';
import { getCallSurface, InvalidInputError, Tool, ToolContext, type ToolEntry } from '@frontmcp/sdk';
import { NAMESPACED_NAME_SEPARATOR } from '@frontmcp/utils';

import CodeCallConfig from '../providers/code-call.config';
import { callNamesOf, checkCodeCallToolAccess, isBlockedSelfReference } from '../security';
import { toolsWithheldFromCaller } from '../security/codecall-discovery-authorities';
import { AuditLoggerService } from '../services/audit-logger.service';
import { generateSmartExample } from '../utils';
import {
  describeToolDescription,
  describeToolInputSchema,
  describeToolOutputSchema,
  type DescribeToolInput,
  type DescribeToolOutput,
} from './describe.schema';

/** JSON Schema type from Zod v4 */
type JsonSchema = JSONSchema.JSONSchema;

/** A Standard Schema that is not Zod's: Valibot, ArkType, ... */
function isOtherStandardSchema(value: unknown): boolean {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null || value instanceof ZodType) {
    return false;
  }
  return typeof (value as { '~standard'?: { validate?: unknown } })['~standard']?.validate === 'function';
}

@Tool({
  name: 'codecall.describe',
  cache: {
    ttl: 60, // 1 minute
    slideWindow: false,
  },
  codecall: {
    enabledInCodeCall: false,
    visibleInListTools: true,
  },
  description: describeToolDescription,
  inputSchema: describeToolInputSchema,
  outputSchema: describeToolOutputSchema,
  annotations: {
    readOnlyHint: true,
    openWorldHint: true,
  },
})
export default class DescribeTool extends ToolContext {
  async execute(input: DescribeToolInput): Promise<DescribeToolOutput> {
    const { toolNames } = input;

    const audit = this.tryGet(AuditLoggerService);
    const executionId = audit ? audit.generateExecutionId() : '';
    const startedAt = Date.now();

    const config = this.get(CodeCallConfig);
    // Counted on the names asked for, found or not, before any is looked up
    const maxDefinitions = config.get('maxDefinitions');
    if (toolNames.length > maxDefinitions) {
      throw new InvalidInputError(
        `codecall.describe describes at most ${maxDefinitions} tools per call; describe the rest in another call`,
      );
    }
    const tools: DescribeToolOutput['tools'] = [];
    const notFound: string[] = [];
    // Describe what the caller of this tool could reach, for that call's surface and its authorities.
    const surface = getCallSurface();
    const withheld = await toolsWithheldFromCaller(this.scope, this.authInfo);
    const callNameOf = callNamesOf(this.scope);

    for (const toolName of toolNames) {
      // Security: Don't allow describing CodeCall tools themselves
      if (isBlockedSelfReference(toolName)) {
        notFound.push(toolName);
        continue;
      }

      // Describe is a discovery surface: a tool the policy withholds is reported exactly like
      // one that does not exist, so its schema and its existence both stay hidden
      // (GHSA-6w3j-82v5-6qrr).
      const access = checkCodeCallToolAccess<ToolEntry>(this.scope, config, toolName, { surface });
      if (!access.allowed) {
        audit?.logSecurityAccessDenied(executionId, toolName, access.reason);
        notFound.push(toolName);
        continue;
      }
      const tool = access.entry;
      if (withheld.has(tool.fullName)) {
        audit?.logSecurityAccessDenied(
          executionId,
          toolName,
          "withheld by the tool's authorities, its enabled or a plugin",
        );
        notFound.push(toolName);
        continue;
      }

      const name = callNameOf(tool);

      // Extract app ID from tool owner or metadata
      const appId = this.extractAppId(tool);

      // Get input schema - convert from Zod to ensure descriptions are included
      const inputSchema = this.getInputSchema(tool);

      // Get output schema as JSON Schema. Prefer the `rawOutputSchema` passthrough
      // (OpenAPI / remote tools) so their output is surfaced — it was previously ignored,
      // leaving those tools with no output schema. Otherwise convert the declared Zod
      // output. Unlike `tools/list`, codecall keeps unions / non-object schemas (useful
      // context for the model), so it uses its own permissive converter.
      const outputSchema = this.getOutputSchema(tool);

      // Generate usage examples: user-provided > smart generation > basic fallback
      const usageExamples = this.generateExamples(name, tool, inputSchema ?? undefined);

      tools.push({
        name,
        appId,
        description: tool.metadata?.description || `Tool: ${name}`,
        inputSchema: (inputSchema as Record<string, unknown>) || null,
        outputSchema: (outputSchema as Record<string, unknown>) || null,
        annotations: tool.metadata?.annotations,
        usageExamples,
      });
    }

    audit?.logDescribe(executionId, toolNames, Date.now() - startedAt);

    return {
      tools,
      notFound: notFound.length > 0 ? notFound : undefined,
    };
  }

  /**
   * Get the input schema for a tool, converting from Zod to JSON Schema.
   * This ensures that property descriptions from .describe() are included.
   *
   * Priority:
   * 1. Convert from tool.inputSchema (Zod) to get descriptions
   * 2. Fall back to rawInputSchema if conversion fails
   * 3. Otherwise the tool's listed JSON Schema (a Standard Schema or JSON Schema inputSchema), or null
   */
  private getInputSchema(tool: ToolEntry<any, any>): JsonSchema | null {
    // First, try to convert from the Zod inputSchema to ensure descriptions are included
    if (tool.inputSchema && typeof tool.inputSchema === 'object' && Object.keys(tool.inputSchema).length > 0) {
      try {
        // tool.inputSchema is a ZodRawShape (Record<string, ZodType>)
        const firstValue = Object.values(tool.inputSchema)[0];
        if (firstValue instanceof ZodType) {
          // Convert Zod shape to JSON Schema - this preserves .describe() annotations
          return toJSONSchema(z.object(tool.inputSchema as Record<string, ZodType>)) as JsonSchema;
        }
      } catch {
        // Fall through to rawInputSchema
      }
    }

    // Fall back to rawInputSchema if available
    if (tool.rawInputSchema) {
      return tool.rawInputSchema as JsonSchema;
    }

    // A Standard Schema (an ArkType one is a function) or a JSON Schema object: the JSON Schema tools/list lists
    const declared: unknown = tool.inputSchema;
    const isOtherSchema =
      typeof declared === 'function' ||
      (typeof declared === 'object' && declared !== null && Object.keys(declared).length > 0);
    return isOtherSchema ? (tool.getInputJsonSchema() as JsonSchema | null) : null;
  }

  /**
   * The tool's output as JSON Schema: its `rawOutputSchema` (OpenAPI / remote tools) or its declared Zod schema or
   * JSON Schema converted, and for any other Standard Schema (an ArkType one is a function) the JSON Schema tools/list
   * takes from it, `outputJsonSchema` when set. Unlike tools/list, a non-object schema is kept: useful to the model.
   */
  private getOutputSchema(tool: ToolEntry): JsonSchema | null {
    const declared: unknown = tool.rawOutputSchema ?? tool.outputSchema;
    if (isOtherStandardSchema(declared)) return tool.getDeclaredOutputJsonSchema() as JsonSchema | null;
    return this.toJsonSchema(declared);
  }

  /**
   * Convert a schema to JSON Schema format.
   * Handles Zod schemas, raw shapes, and already-JSON-Schema objects.
   *
   * Uses Zod v4's built-in z.toJSONSchema() for conversion.
   */
  private toJsonSchema(schema: unknown): JsonSchema | null {
    if (!schema) {
      return null;
    }

    // Check if it's a Zod schema
    if (schema instanceof ZodType) {
      try {
        // Use Zod v4's toJSONSchema conversion
        return toJSONSchema(schema);
      } catch {
        // If conversion fails, return null
        return null;
      }
    }

    // Check if it's a raw Zod shape (Record<string, ZodTypeAny>)
    if (typeof schema === 'object' && schema !== null && !Array.isArray(schema)) {
      const obj = schema as Record<string, unknown>;
      const firstValue = Object.values(obj)[0];

      // If the first value is a ZodType, treat the whole thing as a raw shape
      if (firstValue instanceof ZodType) {
        try {
          // Wrap in z.object and convert using Zod v4's toJSONSchema
          return toJSONSchema(z.object(obj as Record<string, ZodType>) as any) as JsonSchema;
        } catch {
          return null;
        }
      }

      // Already a JSON Schema object
      if ('type' in obj || 'properties' in obj || '$schema' in obj) {
        return schema as JsonSchema;
      }
    }

    // String literal output schemas (like 'text', 'json', etc.) - not a JSON Schema
    if (typeof schema === 'string') {
      return null;
    }

    // Array output schemas - not directly convertible
    if (Array.isArray(schema)) {
      return null;
    }

    return null;
  }

  /**
   * Extract app ID from tool metadata or owner.
   */
  private extractAppId(tool: {
    name?: string;
    metadata?: { codecall?: { appId?: string }; source?: string };
    owner?: { id?: string };
  }): string {
    // Check codecall metadata first
    if (tool.metadata?.codecall?.appId) {
      return tool.metadata.codecall.appId;
    }

    // Check source metadata
    if (tool.metadata?.source) {
      return tool.metadata.source;
    }

    // Check owner
    if (tool.owner?.id) {
      return tool.owner.id;
    }

    // Extract from tool name (namespace.name -> namespace)
    const nameParts = tool.name?.split(NAMESPACED_NAME_SEPARATOR);
    if (nameParts && nameParts.length > 1) {
      return nameParts[0];
    }

    return 'unknown';
  }

  /**
   * Generate up to 5 usage examples for a tool.
   *
   * Priority:
   * 1. User-provided examples from @Tool decorator metadata (up to 5)
   * 2. Without any, one smart intent-based example built from the input schema. It is never added
   *    next to the tool's own examples: those show how the tool is called, and a generated one
   *    only guesses (#647).
   * 3. Returns at least 1 example
   */
  private generateExamples(
    name: string,
    tool: ToolEntry<any, any>,
    inputSchema?: JsonSchema,
  ): Array<{ description: string; code: string }> {
    const result: Array<{ description: string; code: string }> = [];

    // Priority 1: Use user-provided examples from metadata (up to 5)
    const examples = tool.metadata?.examples;
    if (examples && Array.isArray(examples)) {
      for (const ex of examples.slice(0, 5)) {
        result.push({
          description: ex.description || 'Example usage',
          code: `const result = await callTool('${name}', ${JSON.stringify(ex.input, null, 2)});
return result;`,
        });
      }
    }

    // Priority 2: Without user examples, add a smart-generated example
    if (result.length === 0) {
      result.push(generateSmartExample(name, inputSchema, tool.metadata?.description));
    }

    return result.slice(0, 5);
  }
}
