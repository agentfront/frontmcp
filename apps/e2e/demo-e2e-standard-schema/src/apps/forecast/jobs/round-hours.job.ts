import * as v from 'valibot';

import { Job, JobContext, z } from '@frontmcp/sdk';

@Job({
  name: 'round-hours',
  description: 'Reports hours; its Valibot output schema rounds them asynchronously',
  inputSchema: { hours: z.number().optional() },
  outputSchema: v.objectAsync({
    hours: v.pipeAsync(
      v.number(),
      v.transformAsync(async (hours) => Math.round(hours)),
    ),
  }),
  outputJsonSchema: { type: 'object', properties: { hours: { type: 'number' } }, required: ['hours'] },
})
export default class RoundHoursJob extends JobContext {
  async execute(input: { hours?: number }) {
    return { hours: input.hours ?? 'unknown' } as { hours: number };
  }
}
