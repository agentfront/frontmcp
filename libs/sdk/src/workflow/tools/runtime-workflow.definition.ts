import { internalZ as z } from '@frontmcp/lazy-zod';

import { InvalidInputError } from '../../errors';

/** The most steps a workflow registered at runtime may have, and the most steps one of them may depend on. */
export const MAX_RUNTIME_WORKFLOW_STEPS = 100;
/** The longest name of a workflow registered at runtime, of its steps, of the jobs they name and of its tags. */
export const MAX_RUNTIME_WORKFLOW_NAME_LENGTH = 128;
/** The longest description of a workflow registered at runtime, in characters. */
export const MAX_RUNTIME_WORKFLOW_DESCRIPTION_LENGTH = 4096;
/** The most tags of a workflow registered at runtime. */
export const MAX_RUNTIME_WORKFLOW_TAGS = 50;
/** The most bytes the definition of a workflow registered at runtime takes as JSON, static step inputs included. */
export const MAX_RUNTIME_WORKFLOW_BYTES = 65_536;

const nameSchema = z.string().max(MAX_RUNTIME_WORKFLOW_NAME_LENGTH);

export const runtimeWorkflowNameSchema = nameSchema;
export const runtimeWorkflowDescriptionSchema = z.string().max(MAX_RUNTIME_WORKFLOW_DESCRIPTION_LENGTH);
export const runtimeWorkflowTagsSchema = z.array(nameSchema).max(MAX_RUNTIME_WORKFLOW_TAGS);
export const runtimeWorkflowStepsSchema = z
  .array(
    z.object({
      id: nameSchema.describe('Step identifier'),
      jobName: nameSchema.describe('Job name to execute'),
      input: z.record(z.string(), z.unknown()).optional().describe('Static input for the step'),
      dependsOn: z
        .array(nameSchema)
        .max(MAX_RUNTIME_WORKFLOW_STEPS)
        .optional()
        .describe('Step IDs that must complete first'),
      continueOnError: z.boolean().optional().describe('Continue on failure'),
      timeout: z.number().optional().describe('Step timeout in ms'),
    }),
  )
  .max(MAX_RUNTIME_WORKFLOW_STEPS);

/** Refuse a definition that takes more than `MAX_RUNTIME_WORKFLOW_BYTES` as JSON. */
export function assertRuntimeWorkflowSize(definition: {
  name: string;
  description?: string;
  steps: unknown;
  tags?: readonly string[];
}): void {
  const { name, description, steps, tags } = definition;
  const bytes = new TextEncoder().encode(JSON.stringify({ name, description, steps, tags })).byteLength;
  if (bytes > MAX_RUNTIME_WORKFLOW_BYTES) {
    throw new InvalidInputError(
      `A workflow registered at runtime takes at most ${MAX_RUNTIME_WORKFLOW_BYTES} bytes as JSON, this one ${bytes}`,
    );
  }
}
