import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ArchiveApp } from './apps/archive';
import { NotesApp } from './apps/notes';

const port = parseInt(process.env['PORT'] ?? '3100', 10);

// Opt-ins the e2e specs turn on through the environment; unset, the server keeps its defaults.
const missingSessionStatus = process.env['PUBLIC_MISSING_SESSION_STATUS'] === '400' ? 400 : undefined;
const foreignTokens = process.env['PUBLIC_FOREIGN_TOKENS'] as 'reject' | 'anonymous' | undefined;
const publicAccessTools = process.env['PUBLIC_ACCESS_TOOLS']?.split(',').filter(Boolean);
const publicAccessPrompts = process.env['PUBLIC_ACCESS_PROMPTS']?.split(',').filter(Boolean) ?? [];
const publicAccessResources = process.env['PUBLIC_ACCESS_RESOURCES']?.split(',').filter(Boolean);
const withArchive = process.env['PUBLIC_WITH_ARCHIVE'] === '1';

@FrontMcp({
  info: { name: 'Demo E2E Public', version: '0.1.0' },
  apps: withArchive ? [NotesApp, ArchiveApp] : [NotesApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'public',
    ...(foreignTokens && { foreignTokens }),
    ...(publicAccessTools && {
      publicAccess: { tools: publicAccessTools, prompts: publicAccessPrompts, resources: publicAccessResources },
    }),
  },
  ...(missingSessionStatus && { transport: { sessions: { missingSessionStatus } } }),
})
export default class Server {}
