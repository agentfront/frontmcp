/**
 * What a job or workflow run keeps on its record, and what its caller sees of it: logs, progress, `this.runId`, step
 * results and errors, timeouts, lookups by name, and when ready steps start. The jobs that are steps record what
 * happened (`run-events` reads it), and `open-gate` lets the `gated` job end.
 */
import { z } from '@frontmcp/lazy-zod';
import { App, Job, JobContext, Tool, ToolContext, Workflow } from '@frontmcp/sdk';

const events: string[] = [];
let openGate: () => void = () => undefined;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });

@Job({ id: 'report-v2', name: 'report', inputSchema: {}, outputSchema: { ok: z.boolean() } })
class ReportJob extends JobContext {
  async execute() {
    return { ok: true };
  }
}

@Job({ name: 'whoami', inputSchema: {}, outputSchema: { runId: z.string() } })
class WhoAmIJob extends JobContext {
  async execute() {
    return { runId: this.runId };
  }
}

@Job({ name: 'halfway', inputSchema: {}, outputSchema: { kept: z.boolean() } })
class HalfwayJob extends JobContext {
  async execute() {
    return { kept: await this.progress(1, 2, 'halfway') };
  }
}

@Job({ name: 'fails', inputSchema: {}, outputSchema: {} })
class FailsJob extends JobContext {
  async execute(): Promise<Record<string, never>> {
    this.log('about to fail');
    throw new Error('broken');
  }
}

@Job({ name: 'flaky', inputSchema: {}, outputSchema: { attempt: z.number() }, retry: { maxAttempts: 2, backoffMs: 0 } })
class FlakyJob extends JobContext {
  async execute() {
    this.log(`attempt ${this.attempt}`);
    if (this.attempt === 1) throw new Error('first attempt fails');
    return { attempt: this.attempt };
  }
}

@Tool({ name: 'ticket-lookup', description: 'Looks a ticket up by its id', inputSchema: { id: z.string() } })
class TicketLookupTool extends ToolContext {
  async execute({ id }: { id: string }) {
    return { id };
  }
}

/** Calls `ticket-lookup` with an id it refuses, a failure no retry can fix. */
@Tool({ name: 'ticket-summary', description: 'Summarizes a ticket through ticket-lookup', inputSchema: {} })
class TicketSummaryTool extends ToolContext {
  async execute() {
    return this.callTool('ticket-lookup', { id: 7 });
  }
}

@Job({ name: 'ticket-digest', inputSchema: {}, outputSchema: {}, retry: { maxAttempts: 3, backoffMs: 0 } })
class TicketDigestJob extends JobContext {
  async execute() {
    this.log(`attempt ${this.attempt}`);
    await this.callTool('ticket-summary', {});
    return {};
  }
}

@Job({ name: 'gated', inputSchema: {}, outputSchema: {} })
class GatedJob extends JobContext {
  async execute() {
    this.log('started');
    await new Promise<void>((resolve) => (openGate = resolve));
    return {};
  }
}

@Job({ name: 'quick', inputSchema: {}, outputSchema: { count: z.number() } })
class QuickJob extends JobContext {
  async execute() {
    events.push('quick ended');
    return { count: 3 };
  }
}

@Job({ name: 'broken-step', inputSchema: {}, outputSchema: {} })
class BrokenStepJob extends JobContext {
  async execute(): Promise<Record<string, never>> {
    throw new Error('broken step');
  }
}

/** Runs for `ms` (default 5 s) unless its attempt is aborted. */
@Job({ name: 'sleepy', inputSchema: { ms: z.number().optional() }, outputSchema: {} })
class SleepyJob extends JobContext {
  async execute(input: { ms?: number }) {
    await sleep(input.ms ?? 5_000, this.signal);
    events.push(this.signal?.aborted ? 'sleepy aborted' : 'sleepy ended');
    return {};
  }
}

@Job({ name: 'follow', inputSchema: {}, outputSchema: {} })
class FollowJob extends JobContext {
  async execute() {
    events.push('follow started');
    return {};
  }
}

@Workflow({ id: 'nightly-v2', name: 'nightly', steps: [{ id: 'run', jobName: 'report' }] })
class NightlyWorkflow {}

@Workflow({
  name: 'breaks',
  steps: [
    { id: 'count', jobName: 'quick' },
    { id: 'broken', jobName: 'broken-step', dependsOn: ['count'] },
    { id: 'after', jobName: 'quick', dependsOn: ['broken'] },
  ],
})
class BreaksWorkflow {}

@Workflow({
  name: 'overruns',
  timeout: 300,
  steps: [
    { id: 'quick', jobName: 'quick' },
    { id: 'sleepy', jobName: 'sleepy', dependsOn: ['quick'] },
  ],
})
class OverrunsWorkflow {}

/** Sets no timeout: the server's `jobs.defaultWorkflowTimeoutMs` applies. */
@Workflow({ name: 'server-default-timeout', steps: [{ id: 'sleepy', jobName: 'sleepy' }] })
class ServerDefaultTimeoutWorkflow {}

/** `timeout: 0` sets no limit, over the server's default. */
@Workflow({
  name: 'no-limit',
  timeout: 0,
  steps: [{ id: 'sleepy', jobName: 'sleepy', input: { ms: 1_500 } }],
})
class NoLimitWorkflow {}

/** A timeout longer than one timer holds (2147483647 ms) is kept whole, not run out at once. */
@Workflow({
  name: 'thirty-day-limit',
  timeout: 30 * 24 * 60 * 60 * 1000,
  steps: [{ id: 'sleepy', jobName: 'sleepy', input: { ms: 500 }, timeout: 0 }],
})
class ThirtyDayLimitWorkflow {}

const readySteps = [
  { id: 'slow', jobName: 'sleepy', input: { ms: 600 } },
  { id: 'quick', jobName: 'quick' },
  { id: 'follow', jobName: 'follow', dependsOn: ['quick'] },
];

@Workflow({ name: 'batched', startStepsWhenReady: false, steps: readySteps })
class BatchedWorkflow {}

@Workflow({ name: 'eager', steps: readySteps })
class EagerWorkflow {}

/** Every run fails: its step depends on a step it does not have. */
@Workflow({ name: 'dangling', steps: [{ id: 'a', jobName: 'quick', dependsOn: ['missing'] }] })
class DanglingWorkflow {}

@Tool({
  name: 'run-events',
  description: 'What the step jobs recorded since the last clear',
  inputSchema: { clear: z.boolean().optional() },
  outputSchema: { events: z.array(z.string()) },
})
class RunEventsTool extends ToolContext {
  async execute(input: { clear?: boolean }) {
    const seen = [...events];
    if (input.clear) events.length = 0;
    return { events: seen };
  }
}

@Tool({ name: 'open-gate', description: 'Let the gated job end', inputSchema: {}, outputSchema: {} })
class OpenGateTool extends ToolContext {
  async execute() {
    openGate();
    return {};
  }
}

@App({
  name: 'RunRecord',
  description: 'Jobs and workflows whose runs keep their logs, progress and step results',
  jobs: [
    ReportJob,
    WhoAmIJob,
    HalfwayJob,
    FailsJob,
    FlakyJob,
    TicketDigestJob,
    GatedJob,
    QuickJob,
    BrokenStepJob,
    SleepyJob,
    FollowJob,
  ],
  workflows: [
    NightlyWorkflow,
    BreaksWorkflow,
    OverrunsWorkflow,
    ServerDefaultTimeoutWorkflow,
    NoLimitWorkflow,
    ThirtyDayLimitWorkflow,
    BatchedWorkflow,
    EagerWorkflow,
    DanglingWorkflow,
  ],
  tools: [RunEventsTool, OpenGateTool, TicketLookupTool, TicketSummaryTool],
})
export class RunRecordApp {}
