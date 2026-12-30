/**
 * LOCAL-mode server for e2e/stores-per-server.e2e.spec.ts. Several servers, told apart by SERVER_NAME, keep their
 * sign-ins and sessions in the SQLite file STORE_PATH, and accept each other's tokens. STORES_PER_SERVER=1 sets `future.storesPerServer`.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { NotesApp } from './apps/notes';

const parsedPort = parseInt(process.env['PORT'] ?? '3159', 10);
const path = process.env['STORE_PATH'] ?? 'stores-per-server.sqlite';

@FrontMcp({
  info: { name: process.env['SERVER_NAME'] ?? 'desk', version: '0.1.0' },
  apps: [NotesApp],
  logging: { level: LogLevel.Warn },
  http: { port: Number.isNaN(parsedPort) ? 3159 : parsedPort },
  sqlite: { path },
  future: { storesPerServer: process.env['STORES_PER_SERVER'] === '1' ? true : undefined },
  auth: {
    mode: 'local',
    allowDefaultPublic: true,
    requireEmail: false,
    tokenStorage: { sqlite: { path } },
  },
  transport: {
    sessionMode: 'stateful',
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: true },
  },
})
export default class Server {}
