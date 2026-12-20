/**
 * Incremental authorization on a server whose sign-in names the tenant: `authenticate` returns an `org_id` claim and
 * `auth.tenant` reads it. A token minted when the user adds an app keeps that claim.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { NotesApp } from './apps/notes';
import { TasksApp } from './apps/tasks';

const port = parseInt(process.env['PORT'] ?? '3123', 10);

/** Synthetic test key the verifier accepts. */
const EXPECTED_API_KEY = 'sk-test-tenant-key';

@FrontMcp({
  info: { name: 'Demo Incremental Auth With Tenant', version: '0.1.0' },
  apps: [NotesApp, TasksApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'local',
    requireRegisteredClients: false,
    incrementalAuth: { enabled: true, skippedAppBehavior: 'require-auth' },
    tokenStorage: 'memory',
    allowDefaultPublic: false,
    anonymousScopes: ['anonymous'],
    tenant: 'org_id',
    login: {
      fields: { apiKey: { type: 'password', label: 'API Key', required: true } },
      subject: { fromField: 'apiKey', strategy: 'per-account' },
    },
    authenticate: async (input) =>
      input.fields['apiKey'] === EXPECTED_API_KEY
        ? { ok: true, claims: { org_id: 'acme', plan: 'enterprise' } }
        : { ok: false, message: 'Invalid API key', retryField: 'apiKey' },
  },
  transport: {
    sessionMode: 'stateful',
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
