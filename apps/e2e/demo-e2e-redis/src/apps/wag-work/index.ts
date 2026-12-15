import { z } from '@frontmcp/lazy-zod';
import { App, event, Job, JobContext, Tool, ToolContext } from '@frontmcp/sdk';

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
  jobs: [NightlyReportJob],
  tools: [PublishReportTool, ReportAttemptsTool],
})
export class WagWorkApp {}
