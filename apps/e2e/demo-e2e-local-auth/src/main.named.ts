/**
 * LOCAL-mode auth server whose `info.name` comes from SERVER_NAME, so one entry runs several servers that share
 * JWT_SECRET (e2e/local-auth-shared-secret-servers.e2e.spec.ts). LOCAL_ISSUER sets `local.issuer`.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { NotesApp } from './apps/notes';

const parsedPort = parseInt(process.env['PORT'] ?? '3155', 10);

@FrontMcp({
  info: { name: process.env['SERVER_NAME'] ?? 'Demo E2E Local Auth', version: '0.1.0' },
  apps: [NotesApp],
  logging: { level: LogLevel.Warn },
  http: { port: Number.isNaN(parsedPort) ? 3155 : parsedPort },
  auth: {
    mode: 'local',
    requireRegisteredClients: false,
    allowDefaultPublic: false,
    requireEmail: false,
    ...(process.env['LOCAL_ISSUER'] ? { local: { issuer: process.env['LOCAL_ISSUER'] } } : {}),
  },
  transport: {
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
