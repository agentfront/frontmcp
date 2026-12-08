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

/** An output schema whose synchronous validator takes 400 ms. */
const slowlyChecked = {
  '~standard': {
    version: 1 as const,
    vendor: 'e2e',
    validate: (value: unknown) => {
      const until = Date.now() + 400;
      while (Date.now() < until);
      return { value };
    },
  },
};

/** The cleanups the jobs below ran, as `<job>:<reason>`, newest last. */
export const jobCleanupLog: string[] = [];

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

@Job({
  name: 'held-answer',
  description: 'Returns one hour; a plugin holds its answer after finalize until the run is cancelled',
  inputSchema: {},
  outputSchema: doubledHours,
  outputJsonSchema: hoursJsonSchema,
})
export class HeldAnswerJob extends JobContext {
  async execute() {
    return { hours: 1 };
  }
}

@Job({
  name: 'skip-answered',
  description: 'Returns one hour; a plugin skips finalize and answers with hours its validator refuses',
  inputSchema: {},
  outputSchema: doubledHours,
  outputJsonSchema: hoursJsonSchema,
})
export class SkipAnsweredJob extends JobContext {
  async execute() {
    return { hours: 1 };
  }
}

@Job({
  name: 'replaced-stuck',
  description: 'A plugin replaces its result after execute; the validator never settles, and the cleanup is logged',
  inputSchema: {},
  outputSchema: neverChecked,
  outputJsonSchema: { type: 'object' },
  timeout: 300,
  retry: { maxAttempts: 2, backoffMs: 1 },
  cleanup: (_job, reason) => {
    jobCleanupLog.push(`replaced-stuck:${reason}`);
  },
})
export class ReplacedStuckJob extends JobContext {
  async execute() {
    return {};
  }
}

@Job({
  name: 'slowly-checked',
  description: 'Returns at once; its synchronous output validator outlasts the timeout',
  inputSchema: {},
  outputSchema: slowlyChecked,
  outputJsonSchema: { type: 'object' },
  timeout: 300,
})
export class SlowlyCheckedJob extends JobContext {
  async execute() {
    return {};
  }
}
