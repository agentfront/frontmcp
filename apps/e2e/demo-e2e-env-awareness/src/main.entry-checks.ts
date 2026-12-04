/**
 * A server with an `availableWhen` value FrontMCP never reports and two tools under one name. By default it starts,
 * warning once about each. `ENTRY_CHECKS_FUTURE=values` or `=names` turns on the 2.0 check of `availableWhen` values or
 * of entry names, which refuses to start it.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { EntryChecksApp } from './apps/entry-checks';

const DEFAULT_PORT = 3151;
const parsedPort = Number(process.env['PORT']);
const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : DEFAULT_PORT;
const check = process.env['ENTRY_CHECKS_FUTURE'];

@FrontMcp({
  info: { name: 'Demo E2E Entry Checks', version: '0.1.0' },
  apps: [EntryChecksApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public' },
  future: { strictAvailableWhen: check === 'values', uniqueEntryNames: check === 'names' },
})
export default class Server {}
