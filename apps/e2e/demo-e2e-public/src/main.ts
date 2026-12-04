import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { NotesApp } from './apps/notes';

const port = parseInt(process.env['PORT'] ?? '3100', 10);

// Options the e2e specs set through the environment; unset, the server keeps its defaults.
const missingSessionStatus = process.env['PUBLIC_MISSING_SESSION_STATUS'] === '200' ? 200 : undefined;
const foreignTokens = process.env['PUBLIC_FOREIGN_TOKENS'] as 'auto' | 'reject' | 'anonymous' | undefined;
// A comma-separated list of tools, or `none` for a publicAccess that admits no tool and no prompt
const publicAccessTools = process.env['PUBLIC_ACCESS_TOOLS']?.split(',').filter((tool) => tool && tool !== 'none');

@FrontMcp({
  info: { name: 'Demo E2E Public', version: '0.1.0' },
  apps: [NotesApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'public',
    ...(foreignTokens && { foreignTokens }),
    ...(publicAccessTools && { publicAccess: { tools: publicAccessTools, prompts: [] } }),
  },
  ...(missingSessionStatus && { transport: { sessions: { missingSessionStatus } } }),
})
export default class Server {}
