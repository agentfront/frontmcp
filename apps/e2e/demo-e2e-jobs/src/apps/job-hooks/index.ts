import { App } from '@frontmcp/sdk';

import { AuditedFlowWorkflow, AuditedGreetJob, FlakyCountJob } from './jobs/audited.jobs';
import {
  HeldAnswerJob,
  LateAnsweredJob,
  NeverCheckedJob,
  ReplacedStuckJob,
  SkipAnsweredJob,
  SlowlyCheckedJob,
} from './jobs/checked-output.jobs';
import JobAuditPlugin from './plugins/job-audit.plugin';
import LateAnswerPlugin from './plugins/late-answer.plugin';
import { ClearJobAuditTool, GetJobAuditTool } from './tools/job-audit.tools';

/** Jobs whose every attempt a plugin hook on `jobs:execute-job` audits (#700). */
@App({
  name: 'JobHooks',
  description: 'Job attempts audited through the jobs:execute-job flow',
  plugins: [JobAuditPlugin, LateAnswerPlugin],
  jobs: [
    AuditedGreetJob,
    FlakyCountJob,
    NeverCheckedJob,
    LateAnsweredJob,
    HeldAnswerJob,
    SkipAnsweredJob,
    ReplacedStuckJob,
    SlowlyCheckedJob,
  ],
  workflows: [AuditedFlowWorkflow],
  tools: [GetJobAuditTool, ClearJobAuditTool],
})
export class JobHooksApp {}
