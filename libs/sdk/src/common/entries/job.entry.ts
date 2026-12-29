import { toJSONSchema, internalZ as z } from '@frontmcp/lazy-zod';

import type ProviderRegistry from '../../provider/provider.registry';
import { isZodRawShape, requiredJsonSchema } from '../../schema/entry-schema';
import { type ToolInputOf, type ToolOutputOf } from '../decorators';
import { type JobContext, type JobCtorArgs } from '../interfaces';
import { type ToolInputType, type ToolOutputType } from '../metadata';
import { type JobMetadata } from '../metadata/job.metadata';
import { type JobRecord } from '../records';
import { BaseEntry, type EntryOwnerRef } from './base.entry';
import { type SafeTransformResult } from './tool.entry';

export abstract class JobEntry<
  InSchema extends ToolInputType = ToolInputType,
  OutSchema extends ToolOutputType = ToolOutputType,
  In = ToolInputOf<{ inputSchema: InSchema }>,
  Out = ToolOutputOf<{ outputSchema: OutSchema }>,
> extends BaseEntry<JobRecord, JobContext<InSchema, OutSchema, In, Out>, JobMetadata> {
  owner: EntryOwnerRef;
  name: string;
  fullName: string;

  inputSchema: InSchema;
  outputSchema: OutSchema;

  abstract get providers(): ProviderRegistry;

  /** Whether the job was registered at runtime, as a workflow can be: no job is. */
  isDynamic(): boolean {
    return false;
  }

  isHidden(): boolean {
    return this.metadata.hideFromDiscovery === true;
  }

  getTags(): string[] {
    return this.metadata.tags ?? [];
  }

  getLabels(): Record<string, string> {
    return this.metadata.labels ?? {};
  }

  /**
   * Get the job's input schema as JSON Schema.
   */
  getInputJsonSchema(): Record<string, unknown> | null {
    if (this.metadata.inputJsonSchema || (this.inputSchema && !isZodRawShape(this.inputSchema))) {
      const entry = `Job "${this.metadata.name}"`;
      return requiredJsonSchema(entry, 'inputSchema', this.inputSchema, 'input', this.metadata.inputJsonSchema);
    }
    if (this.inputSchema && Object.keys(this.inputSchema).length > 0) {
      try {
        return toJSONSchema(z.object(this.inputSchema)) as Record<string, unknown>;
      } catch {
        return { type: 'object', properties: {} };
      }
    }
    return null;
  }

  /**
   * Get the job's output schema as JSON Schema, or null when there is none to advertise
   * (no schema, or an empty raw shape, which `parseOutput` does not check).
   */
  getOutputJsonSchema(): Record<string, unknown> | null {
    const outSchema = this.outputSchema as unknown;
    if (!outSchema || typeof outSchema === 'string' || Array.isArray(outSchema)) return null;
    if (this.metadata.outputJsonSchema || (!(outSchema instanceof z.ZodType) && !isZodRawShape(outSchema))) {
      const entry = `Job "${this.metadata.name}"`;
      return requiredJsonSchema(entry, 'outputSchema', outSchema, 'output', this.metadata.outputJsonSchema);
    }
    try {
      if (outSchema instanceof z.ZodType) {
        return toJSONSchema(outSchema) as Record<string, unknown>;
      }
      if (outSchema && typeof outSchema === 'object') {
        if (Object.keys(outSchema).length === 0) return null;
        return toJSONSchema(z.object(outSchema as z.ZodRawShape)) as Record<string, unknown>;
      }
    } catch {
      return { type: 'object', properties: {} };
    }
    return null;
  }

  abstract create(
    input: In,
    extra: {
      authInfo: Partial<Record<string, unknown>>;
      contextProviders?: unknown;
      attempt?: number;
      signal?: AbortSignal;
      onProgress?: JobCtorArgs<In>['onProgress'];
      /** The id of the run the attempt belongs to (a workflow step's: its workflow run's), as `this.runId`. */
      runId?: string;
      /** The call `progress()` notifies before protocol 2026-07-28: an inline run's caller. */
      progressTarget?: JobCtorArgs<In>['progressTarget'];
      /** Keeps each line the job logs on its run as it is written. */
      onLog?: JobCtorArgs<In>['onLog'];
    },
  ): JobContext<InSchema, OutSchema, In, Out>;

  abstract parseInput(input: unknown): Promise<In>;

  /** The result as `outputSchema` accepts it; an `outputSchema` whose validator is asynchronous needs {@link parseOutputAsync}. */
  abstract parseOutput(raw: Out | Partial<Out>): unknown;

  /** {@link parseOutput}, awaiting an `outputSchema` whose validator is asynchronous (a Standard Schema's may be). */
  abstract parseOutputAsync(raw: Out | Partial<Out>): Promise<unknown>;

  abstract safeParseOutput(raw: Out | Partial<Out>): SafeTransformResult<unknown>;
}
