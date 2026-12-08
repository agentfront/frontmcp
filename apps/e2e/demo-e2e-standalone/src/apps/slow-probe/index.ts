import { App } from '@frontmcp/sdk';

import ClosedRequestsTool from './tools/closed-requests.tool';
import SlowWaitTool from './tools/slow-wait.tool';

export { ClosingAuditPlugin } from './plugins/closing-audit.plugin';

/** A tool that stays quiet while it runs, for the response stream's keep-alive. */
@App({
  name: 'slow-probe',
  description: 'A tool that stays quiet while it runs',
  tools: [SlowWaitTool, ClosedRequestsTool],
})
export class SlowProbeApp {}
