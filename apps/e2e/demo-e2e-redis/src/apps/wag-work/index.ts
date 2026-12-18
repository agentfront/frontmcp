import { z } from '@frontmcp/lazy-zod';
import { App, event, Job, JobContext, PublicMcpError, Tool, ToolContext, Workflow } from '@frontmcp/sdk';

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

/** How the next check of a `review.posted` subscriber's access goes: it takes afterMs, then refuses or grants. */
let nextReviewCheck: { afterMs: number; refuses: boolean } | undefined;

/** How many checks of a `review.posted` subscriber's access started. */
let reviewChecksStarted = 0;

/** The tags whose first end of a subscription `ledger.changed`'s onUnsubscribe already held back. */
const heldUnsubscribes = new Set<string>();

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A ledger read by check(), by tag: `slow-` subscribes in 3 s, `rounds` has more, `flood` is 20 MB, `-aged` is old, and
 * `slow-late-read` takes 8 s to read its one event.
 */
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
    if (args.tag === 'slow-late-read' && position > 0) return { events: [], cursor };
    if (args.tag === 'slow-late-read') {
      await pause(8_000);
      return { events: [{ data: { n: 0 } }], cursor: '1' };
    }
    return { events: [{ data: { n: position } }], cursor: String(position + 1) };
  },
  async authorize(args) {
    if (policyServiceDown && args.tag.endsWith('-policy')) throw new Error('the policy service is down');
  },
  async onSubscribe(args) {
    if (args.tag.startsWith('slow-')) await pause(3_000);
  },
  // The first end of a `-successor` subscription takes 8 s: its owner subscribes again meanwhile
  async onUnsubscribe(args) {
    if (!args.tag.endsWith('-successor') || heldUnsubscribes.has(args.tag)) return;
    heldUnsubscribes.add(args.tag);
    await pause(8_000);
  },
});

/** Published by `post-review`; `hold-next-review-check` makes the next check of a subscriber slow, then refused or not. */
export const reviewPosted = event({
  name: 'review.posted',
  description: 'Fires when a review is posted',
  payloadSchema: { reviewId: z.string() },
  async authorize() {
    reviewChecksStarted++;
    const check = nextReviewCheck;
    if (!check) return;
    nextReviewCheck = undefined;
    await pause(check.afterMs);
    if (check.refuses) throw new PublicMcpError('the reviewer lost access', 'REVIEW_ACCESS_REVOKED', 403);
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

/** The attempts of `weekly-report` that started, in order. */
const weeklyAttempts: number[] = [];

/** The twin of `nightly-report`, with attempts of its own: its retry waits while the registry cannot be read. */
@Job({
  name: 'weekly-report',
  description: 'Builds the weekly report',
  inputSchema: {},
  outputSchema: { attempt: z.number() },
  retry: { maxAttempts: 2, backoffMs: 4_000 },
  permissions: [{ action: 'read', roles: ['registry-admin'] }],
})
class WeeklyReportJob extends JobContext {
  async execute() {
    weeklyAttempts.push(this.attempt);
    if (this.attempt < 2) throw new Error(`attempt ${this.attempt} failed`);
    return { attempt: this.attempt };
  }
}

/** The attempts of `audit-report` that started, in order, and whether its custom `execute` rule refuses. */
const auditAttempts: number[] = [];
let auditRevoked = false;
/** How long the next call of `audit-report`'s rule takes, and how many such held calls started. */
let nextAuditRuleHoldMs: number | undefined;
let auditRuleHolds = 0;

/**
 * The twin of `weekly-report` with a custom `execute` rule, which `revoke-audit-report` turns to refuse and
 * `hold-next-audit-rule` makes slow.
 */
@Job({
  name: 'audit-report',
  description: 'Builds the audit report',
  inputSchema: {},
  outputSchema: { attempt: z.number() },
  retry: { maxAttempts: 2, backoffMs: 4_000 },
  permissions: [
    { action: 'read', roles: ['registry-admin'] },
    {
      action: 'execute',
      custom: async () => {
        const holdMs = nextAuditRuleHoldMs;
        nextAuditRuleHoldMs = undefined;
        if (holdMs) {
          auditRuleHolds++;
          await pause(holdMs);
        }
        return !auditRevoked;
      },
    },
  ],
})
class AuditReportJob extends JobContext {
  async execute() {
    auditAttempts.push(this.attempt);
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

@Tool({ name: 'post-review', description: 'Publishes review.posted', inputSchema: { reviewId: z.string() } })
class PostReviewTool extends ToolContext {
  async execute({ reviewId }: { reviewId: string }) {
    return this.events.publish(reviewPosted, { reviewId });
  }
}

@Tool({
  name: 'hold-next-review-check',
  description: "Make review.posted's next check of a subscriber take afterMs, then refuse or grant",
  inputSchema: { afterMs: z.number(), refuses: z.boolean() },
})
class HoldNextReviewCheckTool extends ToolContext {
  async execute(check: { afterMs: number; refuses: boolean }) {
    nextReviewCheck = check;
    return check;
  }
}

@Tool({ name: 'review-checks', description: "How many of review.posted's checks started", inputSchema: {} })
class ReviewChecksTool extends ToolContext {
  async execute() {
    return { started: reviewChecksStarted };
  }
}

@Tool({
  name: 'revoke-audit-report',
  description: "Make audit-report's custom execute rule refuse, or allow again",
  inputSchema: { revoked: z.boolean() },
})
class RevokeAuditReportTool extends ToolContext {
  async execute({ revoked }: { revoked: boolean }) {
    auditRevoked = revoked;
    return { revoked };
  }
}

@Tool({
  name: 'hold-next-audit-rule',
  description: "Make the next call of audit-report's custom execute rule take afterMs",
  inputSchema: { afterMs: z.number() },
})
class HoldNextAuditRuleTool extends ToolContext {
  async execute({ afterMs }: { afterMs: number }) {
    nextAuditRuleHoldMs = afterMs;
    return { afterMs };
  }
}

@Tool({ name: 'report-attempts', description: 'The attempts of nightly-report that started', inputSchema: {} })
class ReportAttemptsTool extends ToolContext {
  async execute() {
    return {
      attempts: [...startedAttempts],
      weeklyAttempts: [...weeklyAttempts],
      auditAttempts: [...auditAttempts],
      auditRuleHolds,
    };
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
  events: [reportReady, ledgerChanged, noticePosted, reviewPosted],
  jobs: [NightlyReportJob, WeeklyReportJob, AuditReportJob, NightlyReportDetachedJob, CollectStepJob, SummaryStepJob],
  workflows: [NightlyPipelineWorkflow],
  tools: [
    PublishReportTool,
    PostNoticeTool,
    PostReviewTool,
    HoldNextReviewCheckTool,
    ReviewChecksTool,
    RevokeAuditReportTool,
    HoldNextAuditRuleTool,
    ReportAttemptsTool,
    LedgerChecksTool,
    PolicyServiceTool,
  ],
})
export class WagWorkApp {}
