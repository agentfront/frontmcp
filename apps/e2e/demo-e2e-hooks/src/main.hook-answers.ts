/**
 * A server whose hooks answer tool calls, with custom flows and a closing-stage hook. `HOOK_ANSWERS_REMOVED_FLAGS=1`
 * still sets the 1.15 `future` flags 2.0 made the behaviour, which are ignored with one warning each.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { HookAnswersApp } from './apps/hook-answers';
import RequestClosePlugin from './apps/hook-answers/plugins/request-close.plugin';

const port = parseInt(process.env['PORT'] ?? '3122', 10);
const removedFlags = process.env['HOOK_ANSWERS_REMOVED_FLAGS'] === '1';
// A JS or JSON config can still carry them; TypeScript refuses them
const removedFuture = { finalizeHookAnswers: true, uniqueFlowNames: false, finalizeAfterStream: true } as object;

@FrontMcp({
  info: { name: 'Demo E2E Hook Answers', version: '0.1.0' },
  apps: [HookAnswersApp],
  plugins: [RequestClosePlugin],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  ...(removedFlags ? { future: removedFuture } : {}),
})
export default class Server {}
