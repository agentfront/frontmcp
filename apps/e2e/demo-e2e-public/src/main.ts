import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ArchiveApp } from './apps/archive';
import { NotesApp } from './apps/notes';

const port = parseInt(process.env['PORT'] ?? '3100', 10);

// Options the e2e specs set through the environment; unset, the server keeps its defaults.
const missingSessionStatus = process.env['PUBLIC_MISSING_SESSION_STATUS'] === '200' ? 200 : undefined;
const foreignTokens = process.env['PUBLIC_FOREIGN_TOKENS'] as 'auto' | 'reject' | 'anonymous' | undefined;
// A comma-separated list of tools, or `none` for a publicAccess that admits no tool and no prompt
const publicAccessTools = process.env['PUBLIC_ACCESS_TOOLS']?.split(',').filter((tool) => tool && tool !== 'none');
// A comma-separated list of resources (URIs, URI templates or names), or `none`; unset, it follows the tools
const publicAccessResources = process.env['PUBLIC_ACCESS_RESOURCES']
  ?.split(',')
  .filter((resource) => resource && resource !== 'none');
// A comma-separated list of prompts; unset, publicAccess that lists tools admits no prompt
const publicAccessPrompts = process.env['PUBLIC_ACCESS_PROMPTS']?.split(',').filter(Boolean) ?? [];
// `1` adds an archive app whose tool, prompt and resource share their names with the notes app's
const withArchive = process.env['PUBLIC_WITH_ARCHIVE'] === '1';
const publicAccessRateLimit = process.env['PUBLIC_ACCESS_RATE_LIMIT']
  ? parseInt(process.env['PUBLIC_ACCESS_RATE_LIMIT'], 10)
  : undefined;
const publicAccess =
  publicAccessTools || publicAccessResources || publicAccessRateLimit
    ? {
        ...(publicAccessTools && { tools: publicAccessTools, prompts: publicAccessPrompts }),
        ...(publicAccessResources && { resources: publicAccessResources }),
        ...(publicAccessRateLimit && { rateLimit: publicAccessRateLimit }),
      }
    : undefined;

@FrontMcp({
  info: { name: 'Demo E2E Public', version: '0.1.0' },
  apps: withArchive ? [NotesApp, ArchiveApp] : [NotesApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'public',
    ...(foreignTokens && { foreignTokens }),
    ...(publicAccess && { publicAccess }),
  },
  ...(missingSessionStatus && { transport: { sessions: { missingSessionStatus } } }),
})
export default class Server {}
