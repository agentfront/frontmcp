import { App } from '@frontmcp/sdk';

import {
  AnswerNowJob,
  HeldAfterFinalizeJob,
  OutlastTimeoutJob,
  ReportProgressJob,
  WaitForCancelJob,
} from './jobs/durable.jobs';
import HoldAnswerPlugin from './plugins/hold-answer.plugin';
import { GetDurableLogTool } from './tools/durable-log.tools';

/** Jobs that are cancelled, time out, clean up and report progress (proposal 2.2 a). */
@App({
  name: 'Durable',
  description: 'Durable job runs: cancel, timeout, cleanup, admission and progress',
  plugins: [HoldAnswerPlugin],
  jobs: [WaitForCancelJob, OutlastTimeoutJob, ReportProgressJob, AnswerNowJob, HeldAfterFinalizeJob],
  tools: [GetDurableLogTool],
})
export class DurableApp {}
