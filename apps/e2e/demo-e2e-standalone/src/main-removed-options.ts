import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ParentApp } from './apps/parent';

const port = parseInt(process.env['PORT'] ?? '3104', 10);
const removedOption = process.env['REMOVED_OPTION'];

const removedOptions: Record<string, object> = {
  session: { session: { sessionMode: 'stateless' } },
  sessionMode: { transport: { sessionMode: 'stateless' } },
};

/** E2E server that sets the pre-1.0 option `REMOVED_OPTION` names, as a JavaScript config still could (BC2-053). */
function defineServer() {
  @FrontMcp({
    info: { name: 'Demo E2E Removed Options', version: '0.1.0' },
    apps: [ParentApp],
    logging: { level: LogLevel.Warn },
    http: { port },
    auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
    ...(removedOption ? removedOptions[removedOption] : {}),
  })
  class Server {}
  return Server;
}

// The refusal's message alone: an uncaught error also prints its minified source line, longer than a pipe keeps
try {
  defineServer();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
