import { z } from '@frontmcp/lazy-zod';
import { App, event, Job, JobContext, Tool, ToolContext, Workflow } from '@frontmcp/sdk';

/** Fires when a report is ready; an agent subscribes to it by webhook. */
export const reportReady = event({
  name: 'report.ready',
  description: 'Fires when a report is ready',
  payloadSchema: { reportId: z.string() },
});

/** The attempts of `nightly-report` that started, in order. */
const startedAttempts: number[] = [];

/** Fails its first attempt and is retried 4 s later, so its owner's entry can change between attempts. */
@Job({
  name: 'nightly-report',
  description: 'Builds the nightly report',
  inputSchema: {},
  outputSchema: { attempt: z.number() },
  retry: { maxAttempts: 2, backoffMs: 4_000 },
  permissions: [{ action: 'read', roles: ['registry-admin'] }],
})
class NightlyReportJob extends JobContext {
  async execute() {
    startedAttempts.push(this.attempt);
    if (this.attempt < 2) throw new Error(`attempt ${this.attempt} failed`);
    return { attempt: this.attempt };
  }
}

/** The detached twin of `nightly-report`: it runs in a process of its own, so its attempts go to the run's logs. */
@Job({
  name: 'nightly-report-detached',
  description: 'Builds the nightly report in a process of its own',
  inputSchema: {},
  outputSchema: { attempt: z.number() },
  runner: 'detached',
  retry: { maxAttempts: 2, backoffMs: 5_000 },
  permissions: [{ action: 'read', roles: ['registry-admin'] }],
})
class NightlyReportDetachedJob extends JobContext {
  async execute() {
    this.log(`attempt ${this.attempt}`);
    if (this.attempt < 2) throw new Error(`attempt ${this.attempt} failed`);
    return { attempt: this.attempt };
  }
}

/** Takes 3 s, so its owner's entry can change before the next step starts. */
@Job({ name: 'collect-step', description: 'Collects the figures of the report', inputSchema: {}, outputSchema: {} })
class CollectStepJob extends JobContext {
  async execute() {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    return {};
  }
}

@Job({ name: 'summary-step', description: 'Writes the summary of the report', inputSchema: {}, outputSchema: {} })
class SummaryStepJob extends JobContext {
  async execute() {
    return {};
  }
}

/** Its last step may fail without failing the run: a refused owner still ends it. */
@Workflow({
  name: 'nightly-pipeline',
  description: 'Collects the figures, then writes the summary',
  permissions: [{ action: 'read', roles: ['registry-admin'] }],
  steps: [
    { id: 'collect', jobName: 'collect-step' },
    { id: 'summary', jobName: 'summary-step', dependsOn: ['collect'], continueOnError: true },
  ],
})
class NightlyPipelineWorkflow {}

@Tool({ name: 'publish-report', description: 'Publishes report.ready', inputSchema: { reportId: z.string() } })
class PublishReportTool extends ToolContext {
  async execute({ reportId }: { reportId: string }) {
    return this.events.publish(reportReady, { reportId });
  }
}

@Tool({ name: 'report-attempts', description: 'The attempts of nightly-report that started', inputSchema: {} })
class ReportAttemptsTool extends ToolContext {
  async execute() {
    return { attempts: [...startedAttempts] };
  }
}

@App({
  id: 'wag-work',
  name: 'WAG work',
  events: [reportReady],
  jobs: [NightlyReportJob, NightlyReportDetachedJob, CollectStepJob, SummaryStepJob],
  workflows: [NightlyPipelineWorkflow],
  tools: [PublishReportTool, ReportAttemptsTool],
})
export class WagWorkApp {}
