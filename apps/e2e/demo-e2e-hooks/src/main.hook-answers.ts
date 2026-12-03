/**
 * A server whose hooks answer tool calls, with custom flows and a closing-stage hook. `HOOK_ANSWERS_FUTURE=1` turns on
 * the 2.0 behaviors: hook answers finalized as the tool's output, refused flow names, and closing stages after a stream.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { HookAnswersApp } from './apps/hook-answers';
import RequestClosePlugin from './apps/hook-answers/plugins/request-close.plugin';

const port = parseInt(process.env['PORT'] ?? '3122', 10);
const future = process.env['HOOK_ANSWERS_FUTURE'] === '1';

@FrontMcp({
  info: { name: 'Demo E2E Hook Answers', version: '0.1.0' },
  apps: [HookAnswersApp],
  plugins: [RequestClosePlugin],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  ...(future ? { future: { finalizeHookAnswers: true, uniqueFlowNames: true, finalizeAfterStream: true } } : {}),
})
export default class Server {}
