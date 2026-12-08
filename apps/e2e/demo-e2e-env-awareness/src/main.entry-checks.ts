/**
 * A server for the startup checks of entries. `ENTRY_CHECKS=values` adds an `availableWhen` value FrontMCP never
 * reports, `=names` a second tool under one name, and `=surfaces` two `audit` tools on one surface: each refuses to
 * start it (BC2-014, BC2-015).
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { EntryChecksApp } from './apps/entry-checks';

const DEFAULT_PORT = 3151;
const parsedPort = Number(process.env['PORT']);
const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : DEFAULT_PORT;

@FrontMcp({
  info: { name: 'Demo E2E Entry Checks', version: '0.1.0' },
  apps: [EntryChecksApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
})
export default class Server {}
