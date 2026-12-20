/**
 * Incremental authorization with `incrementalAuth.requireSignIn` left at its default (true): opening an "authorize
 * this app" link outside the browser that signed its user in shows the sign-in page, and the app is added only for
 * the user the link was made for. Two API keys sign in two users.
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { NotesApp } from './apps/notes';
import { TasksApp } from './apps/tasks';

const port = parseInt(process.env['PORT'] ?? '3124', 10);

/** Synthetic test keys, one per user. */
const USERS: Record<string, string> = { 'sk-test-ada': 'user-ada', 'sk-test-bob': 'user-bob' };

@FrontMcp({
  info: { name: 'Demo Incremental Auth With Sign-In', version: '0.1.0' },
  apps: [NotesApp, TasksApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'local',
    requireRegisteredClients: false,
    incrementalAuth: { enabled: true, skippedAppBehavior: 'require-auth' },
    connect: { requireSignedInBrowser: process.env['REQUIRE_SIGNED_IN_BROWSER'] !== 'false' },
    tokenStorage: 'memory',
    allowDefaultPublic: false,
    anonymousScopes: ['anonymous'],
    login: { fields: { apiKey: { type: 'password', label: 'API Key', required: true } } },
    authenticate: async (input) => {
      const sub = USERS[input.fields['apiKey'] ?? ''];
      return sub ? { ok: true, sub } : { ok: false, message: 'Invalid API key', retryField: 'apiKey' };
    },
  },
  transport: {
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
