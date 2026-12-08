import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { createMockOwner, createMockProviderRegistry } from '../../__test-utils__/mocks';
import { JobContext, type JobMetadata, type WorkflowEntry } from '../../common';
import { JobKind, type JobRecord } from '../../common/records/job.record';
import { EntrySchemaError, InvalidInputError, InvalidOutputError } from '../../errors';
import { parseWorkflowInput } from '../../workflow/workflow.utils';
import { JobInstance } from '../job.instance';

class ScaleJob extends JobContext {
  async execute(input: { city: string; days: number }) {
    return { city: input.city, hours: input.days * 24 };
  }
}

function scaleJob(metadata: Partial<JobMetadata>): JobInstance {
  const record = {
    kind: JobKind.CLASS_TOKEN,
    provide: ScaleJob,
    metadata: { name: 'scale', inputSchema: {}, outputSchema: {}, ...metadata },
  } as unknown as JobRecord;
  return new JobInstance(record, createMockProviderRegistry(), createMockOwner());
}

const valibotInput = v.object({ city: v.pipe(v.string(), v.minLength(2)), days: v.number() });

describe('JobInstance with a Standard Schema', () => {
  it('parses a Valibot input and lists its JSON Schema', async () => {
    const job = scaleJob({ inputSchema: toStandardJsonSchema(valibotInput) });
    await job.ready;

    await expect(job.parseInput({ city: 'Paris', days: 2 })).resolves.toEqual({ city: 'Paris', days: 2 });
    const error = await job.parseInput({ city: 'P', days: 'x' }).catch((caught: unknown) => caught);
    expect((error as z.ZodError).issues.map(({ path }) => path)).toEqual([['city'], ['days']]);
    expect(job.getInputJsonSchema()).toMatchObject({ type: 'object', required: ['city', 'days'] });
  });

  it('checks the output with an ArkType schema', async () => {
    const job = scaleJob({ outputSchema: type({ city: 'string', hours: 'number' }) });
    await job.ready;

    expect(job.parseOutput({ city: 'Paris', hours: 48 })).toEqual({ city: 'Paris', hours: 48 });
    expect(() => job.parseOutput({ city: 'Paris' } as never)).toThrow();
    expect(job.getOutputJsonSchema()).toMatchObject({ type: 'object', required: ['city', 'hours'] });
  });

  it('fails startup for a schema without JSON Schema unless inputJsonSchema is given', async () => {
    await expect(scaleJob({ inputSchema: valibotInput }).ready).rejects.toThrow(EntrySchemaError);

    const inputJsonSchema = { type: 'object', properties: { city: { type: 'string' } } };
    const job = scaleJob({ inputSchema: valibotInput, inputJsonSchema });
    await job.ready;
    expect(job.getInputJsonSchema()).toEqual(inputJsonSchema);
  });

  describe('an asynchronous output validator', () => {
    const hoursJsonSchema = { type: 'object', properties: { hours: { type: 'number' } }, required: ['hours'] };
    const asyncHours = v.objectAsync({
      hours: v.pipeAsync(
        v.number(),
        v.transformAsync(async (hours) => hours * 2),
      ),
    });

    it('validates the output and its transform once awaited', async () => {
      const job = scaleJob({ outputSchema: asyncHours, outputJsonSchema: hoursJsonSchema });
      await job.ready;

      await expect(job.parseOutputAsync({ hours: 24 })).resolves.toEqual({ hours: 48 });
      await expect(job.parseOutputAsync({ hours: 'a day' } as never)).rejects.toBeInstanceOf(InvalidOutputError);
    });

    it('still checks a synchronous schema through the async path', async () => {
      const job = scaleJob({ outputSchema: type({ city: 'string', hours: 'number' }) });
      await job.ready;

      await expect(job.parseOutputAsync({ city: 'Paris', hours: 48 })).resolves.toEqual({ city: 'Paris', hours: 48 });
      await expect(job.parseOutputAsync({ city: 'Paris' } as never)).rejects.toBeInstanceOf(InvalidOutputError);
    });
  });

  it('keeps a Zod raw shape working', async () => {
    const job = scaleJob({ inputSchema: { city: z.string(), days: z.number() } });
    await job.ready;
    await expect(job.parseInput({ city: 'Paris', days: 2, extra: 1 })).resolves.toEqual({ city: 'Paris', days: 2 });
  });
});

describe('parseWorkflowInput with a Standard Schema', () => {
  const workflowOf = (inputSchema: unknown) =>
    ({ name: 'trip', metadata: { inputSchema } }) as unknown as WorkflowEntry;

  it('parses an ArkType input', async () => {
    const workflow = workflowOf(type({ city: 'string >= 2', days: 'number' }));
    await expect(parseWorkflowInput(workflow, { city: 'Rome', days: 1 })).resolves.toEqual({ city: 'Rome', days: 1 });
  });

  it('refuses invalid input with INVALID_INPUT', async () => {
    const workflow = workflowOf(toStandardJsonSchema(valibotInput));
    await expect(parseWorkflowInput(workflow, { city: 'R' })).rejects.toThrow(InvalidInputError);
  });
});
