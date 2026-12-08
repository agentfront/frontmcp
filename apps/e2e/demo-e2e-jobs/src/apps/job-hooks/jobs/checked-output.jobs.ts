import { Job, JobContext } from '@frontmcp/sdk';

/** An output schema whose asynchronous validator never settles. */
const neverChecked = {
  '~standard': { version: 1 as const, vendor: 'e2e', validate: () => new Promise<never>(() => undefined) },
};

/** An output schema whose asynchronous validator doubles `hours`. */
const doubledHours = {
  '~standard': {
    version: 1 as const,
    vendor: 'e2e',
    validate: async (value: unknown) => {
      const hours = (value as { hours?: unknown } | undefined)?.hours;
      return typeof hours === 'number'
        ? { value: { hours: hours * 2 } }
        : { issues: [{ message: 'hours is a number' }] };
    },
  },
};

const hoursJsonSchema = { type: 'object', properties: { hours: { type: 'number' } }, required: ['hours'] };

@Job({
  name: 'never-checked',
  description: 'Returns at once; its output validator never settles',
  inputSchema: {},
  outputSchema: neverChecked,
  outputJsonSchema: { type: 'object' },
  timeout: 300,
})
export class NeverCheckedJob extends JobContext {
  async execute() {
    return {};
  }
}

@Job({
  name: 'late-answered',
  description: 'Returns one hour; a plugin replaces its answer after finalize, and the validator doubles it',
  inputSchema: {},
  outputSchema: doubledHours,
  outputJsonSchema: hoursJsonSchema,
})
export class LateAnsweredJob extends JobContext {
  async execute() {
    return { hours: 1 };
  }
}
