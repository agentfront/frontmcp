/**
 * Refusals on the MCP endpoint: a probe plugin throws out of the `http:request` flow or answers a request itself, as
 * its `x-probe` header asks. With `REFUSALS_STATIC_KEY` the server takes that bearer key and nothing else.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ErrorsApp } from './apps/errors';
import { RefusalProbePlugin } from './refusals/refusal-probe.plugin';

const port = parseInt(process.env['PORT'] ?? '3115', 10);
const staticKey = process.env['REFUSALS_STATIC_KEY'];

@FrontMcp({
  info: { name: 'Demo E2E Refusals', version: '0.1.0' },
  apps: [ErrorsApp],
  plugins: [RefusalProbePlugin],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: staticKey
    ? { mode: 'static', tokens: [staticKey] }
    : { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
})
export default class Server {}
