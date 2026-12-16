import { z } from '@frontmcp/lazy-zod';
import { App, event, Job, JobContext, Tool, ToolContext, Workflow } from '@frontmcp/sdk';

/** Fires when a report is ready; an agent subscribes to it by webhook. */
export const reportReady = event({
  name: 'report.ready',
  description: 'Fires when a report is ready',
  payloadSchema: { reportId: z.string() },
});

/** Each call of `ledger.changed`'s check(), in order: the subscription's tag and the cursor it was asked from. */
const ledgerChecks: Array<{ tag: string; cursor: string | null }> = [];
const FLOOD_FILLER = 'x'.repeat(100_000);

/** Whether the policy service authorize() asks is down: a check of a reader's access cannot then be made. */
let policyServiceDown = false;

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A ledger read by check(), by tag: `slow-` subscribes in 3 s, `rounds` has more, `flood` is 20 MB, `-aged` is old. */
export const ledgerChanged = event({
  name: 'ledger.changed',
  description: 'Fires when the upstream ledger changes',
  inputSchema: { tag: z.string() },
  payloadSchema: { n: z.number(), filler: z.string().optional() },
  async check(args, cursor) {
    ledgerChecks.push({ tag: args.tag, cursor });
    if (cursor === null) return { events: [], cursor: '0' };
    const position = Number(cursor);
    if (args.tag.startsWith('flood') && position >= 10) return { events: [], cursor };
    if (args.tag.startsWith('flood')) {
      const events = Array.from({ length: 20 }, (_, index) => ({
        data: { n: position * 20 + index, filler: FLOOD_FILLER },
      }));
      return { events, cursor: String(position + 1), hasMore: position < 9 };
    }
    if (args.tag.endsWith('-aged') && position === 0) {
      const hourAgo = new Date(Date.now() - 3_600_000).toISOString();
      return { events: [{ data: { n: -1 }, timestamp: hourAgo }, { data: { n: 0 } }], cursor: '1' };
    }
    if (args.tag.endsWith('-aged')) return { events: [], cursor };
    if (args.tag === 'rounds' && position === 0) {
      await pause(3_000);
      return { events: [{ data: { n: 0 } }], cursor: '1', hasMore: true };
    }
    if (args.tag === 'rounds' && position > 1) return { events: [], cursor };
    return { events: [{ data: { n: position } }], cursor: String(position + 1) };
  },
  async authorize(args) {
    if (policyServiceDown && args.tag.endsWith('-policy')) throw new Error('the policy service is down');
  },
  async onSubscribe(args) {
    if (args.tag.startsWith('slow-')) await pause(3_000);
  },
});

/** Published by `post-notice`; a stream whose tag starts with `slow-` opens in 3 s, before it replays its cursor. */
export const noticePosted = event({
  name: 'notice.posted',
  description: 'Fires when a notice is posted',
  inputSchema: { tag: z.string() },
  payloadSchema: { noticeId: z.string() },
  async onSubscribe(args) {
    if (args.tag.startsWith('slow-')) await pause(3_000);
  },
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

@Tool({ name: 'post-notice', description: 'Publishes notice.posted', inputSchema: { noticeId: z.string() } })
class PostNoticeTool extends ToolContext {
  async execute({ noticeId }: { noticeId: string }) {
    return this.events.publish(noticePosted, { noticeId });
  }
}

@Tool({ name: 'report-attempts', description: 'The attempts of nightly-report that started', inputSchema: {} })
class ReportAttemptsTool extends ToolContext {
  async execute() {
    return { attempts: [...startedAttempts] };
  }
}

@Tool({ name: 'ledger-checks', description: "The calls of ledger.changed's check() on this instance", inputSchema: {} })
class LedgerChecksTool extends ToolContext {
  async execute() {
    return { checks: [...ledgerChecks] };
  }
}

@Tool({
  name: 'policy-service',
  description: "Take down or bring back the policy service ledger.changed's authorize() asks",
  inputSchema: { down: z.boolean() },
})
class PolicyServiceTool extends ToolContext {
  async execute({ down }: { down: boolean }) {
    policyServiceDown = down;
    return { down };
  }
}

@App({
  id: 'wag-work',
  name: 'WAG work',
  events: [reportReady, ledgerChanged, noticePosted],
  jobs: [NightlyReportJob, NightlyReportDetachedJob, CollectStepJob, SummaryStepJob],
  workflows: [NightlyPipelineWorkflow],
  tools: [PublishReportTool, PostNoticeTool, ReportAttemptsTool, LedgerChecksTool, PolicyServiceTool],
})
export class WagWorkApp {}
