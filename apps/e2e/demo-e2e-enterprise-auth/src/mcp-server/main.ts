/**
 * An MCP server at /mcp with its own authorization server, for machines (client credentials) and for people whom an
 * enterprise identity provider names (ID-JAG). `options.ts` lists what a test sets; MCP_ISSUER pins the issuer, which
 * instances behind one address share.
 */
import '../test-clock';

import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { appsFrom, authFrom } from './options';

const port = Number(process.env['PORT'] ?? 51000);

@FrontMcp({
  info: { name: 'Demo E2E Enterprise Auth', version: '0.1.0' },
  apps: appsFrom(process.env),
  logging: { level: LogLevel.Warn },
  http: { port, entryPath: '/mcp' },
  auth: authFrom(process.env, process.env['MCP_ISSUER'] ?? `http://localhost:${port}`),
})
export default class Server {}
