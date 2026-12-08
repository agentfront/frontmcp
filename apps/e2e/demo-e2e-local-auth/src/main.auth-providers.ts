// A local-mode server whose authProvidersVault keeps credentials in its SQLite auth.tokenStorage
// (e2e/local-auth-auth-providers-storage.e2e.spec.ts), and two global providers (e2e/local-auth-global-providers).
// INSTANCE_NAME tells the credentials of each process apart. GITHUB_ON_REVOKE=1 gives github an onRevoke.
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { AuthProvidersApp, recordCallerFields, upstreamRevocations } from './apps/auth-providers';

const port = parseInt(process.env['PORT'] ?? '3160', 10);
const instanceName = process.env['INSTANCE_NAME'] ?? 'instance';
const apiKey = 'sk-test-auth-providers';
// Options accepted but not applied yet, which the server names at startup (e2e/local-auth-unapplied-options.e2e.spec.ts)
const unappliedOptions = process.env['AUTH_PROVIDERS_UNAPPLIED_OPTIONS'] === '1';
const githubOnRevoke = process.env['GITHUB_ON_REVOKE'] === '1';

let acquisitions = 0;
let serverKeys = 0;

@FrontMcp({
  info: { name: 'Demo E2E Local Auth (auth providers)', version: '0.1.0' },
  apps: [AuthProvidersApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'local',
    requireRegisteredClients: false,
    allowDefaultPublic: false,
    tokenStorage: { sqlite: { path: process.env['TOKEN_STORAGE_SQLITE_PATH'] ?? './auth-providers-e2e.sqlite' } },
    login: {
      title: 'Sign in with your API key',
      fields: { apiKey: { type: 'password', label: 'API Key', required: true } },
      subject: { fromField: 'apiKey', strategy: 'per-account' },
    },
    authenticate: async (input) =>
      input.fields['apiKey'] === apiKey
        ? { ok: true }
        : { ok: false, message: 'Invalid API key', retryField: 'apiKey' },
  },
  authProvidersVault: {
    // These tools read credentials back to the tests, so results are sent as built (BC2-072)
    redactToolResults: false,
    useSharedStorage: process.env['AUTH_PROVIDERS_SHARED_STORAGE'] !== 'false',
    providers: [
      {
        name: 'github',
        scope: 'user',
        loading: unappliedOptions ? 'eager' : 'lazy',
        ...(unappliedOptions && { required: true }),
        factory: async (context) => {
          recordCallerFields('github', context);
          return { type: 'bearer', token: `github-${instanceName}-${++acquisitions}` };
        },
        ...(githubOnRevoke && { onRevoke: async () => void upstreamRevocations.github++ }),
      },
      ...['server-key', 'rotating-key'].map((name) => ({
        name,
        scope: 'global' as const,
        loading: 'lazy' as const,
        refreshableByCaller: name === 'rotating-key',
        factory: async (context: object) => {
          recordCallerFields(name, context);
          return { type: 'bearer' as const, token: `${name}-${++serverKeys}` };
        },
        refresh: async (context: object) => {
          recordCallerFields(name, context);
          return { type: 'bearer' as const, token: `${name}-refreshed-${++serverKeys}` };
        },
      })),
    ],
  },
  transport: {
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
