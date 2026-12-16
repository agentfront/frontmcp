/**
 * Single-operator LOCAL-mode auth server for E2E testing.
 *
 * This server signs its own tokens (`auth.mode: 'local'`) WITHOUT consent or
 * federated login — so `/oauth/authorize` renders the simple login page and
 * `/oauth/callback` mints an authorization code directly. It exercises the
 * recently-landed local-auth fixes:
 *
 *   - #466: a non-federated local login completes (mints a code, no 500)
 *   - #468: `requireEmail: false` mints a code WITHOUT an email, deriving a
 *           STABLE anonymous `sub` from `anonymousSubject`
 *   - #467: discovery docs advertise reachable, host-derived OAuth URLs at root
 *   - #473: `/oauth/token` accepts urlencoded (and hybrid Content-Type) bodies
 *   - #472/#458: `tokenStorage: { sqlite: { path } }` survives a server restart
 *
 * `tokenStorage` is selected from env so a single entry can be reused for both
 * the in-memory and the persistent scenarios:
 *   - TOKEN_STORAGE_SQLITE_PATH set  → `{ sqlite: { path } }` (persistent), encrypted
 *                                      with TOKEN_STORAGE_SQLITE_SECRET when set
 *   - TOKEN_STORAGE_REDIS_CLUSTER    → `{ redis: { cluster: { nodes }, keyPrefix } }`, the nodes
 *                                      as `host:port,...`, the prefix TOKEN_STORAGE_REDIS_PREFIX
 *   - otherwise                      → 'memory' (default)
 */
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { NotesApp } from './apps/notes';

const parsedPort = parseInt(process.env['PORT'] ?? '3155', 10);
const port = Number.isNaN(parsedPort) ? 3155 : parsedPort;

const sqlitePath = process.env['TOKEN_STORAGE_SQLITE_PATH'];
const sqliteSecret = process.env['TOKEN_STORAGE_SQLITE_SECRET'];
const redisClusterNodes = (process.env['TOKEN_STORAGE_REDIS_CLUSTER'] ?? '')
  .split(',')
  .filter(Boolean)
  .map((node) => ({ host: node.split(':')[0], port: Number(node.split(':')[1]) }));

function selectTokenStorage() {
  if (sqlitePath) {
    return { sqlite: { path: sqlitePath, ...(sqliteSecret ? { encryption: { secret: sqliteSecret } } : {}) } };
  }
  if (redisClusterNodes.length > 0) {
    return {
      redis: { cluster: { nodes: redisClusterNodes }, keyPrefix: process.env['TOKEN_STORAGE_REDIS_PREFIX'] ?? '' },
    };
  }
  return 'memory' as const;
}

const tokenStorage = selectTokenStorage();

// Email opt-out is the focus of #468. Default to opted-out for this single
// operator server, but allow a test to force the historical require-email
// behavior via REQUIRE_EMAIL=true.
const requireEmail = process.env['REQUIRE_EMAIL'] === 'true';
// A login page whose custom fields replace the email input, with no authenticate verifier
// (e2e/local-auth-login-fields.e2e.spec.ts).
const apiKeyLoginFields = process.env['LOGIN_API_KEY_FIELDS'] === '1';
// People sign in as the username they type, and CLIENT_CREDENTIALS=1 reserves client: (e2e/local-auth-reserved-subjects)
const usernameLogin = process.env['USERNAME_LOGIN'] === '1';
const clientCredentials = process.env['CLIENT_CREDENTIALS'] === '1';

@FrontMcp({
  info: { name: 'Demo E2E Local Auth', version: '0.1.0' },
  apps: [NotesApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: {
    mode: 'local',
    // The e2e specs sign in with ad-hoc client ids that aren't registered.
    requireRegisteredClients: false,
    // No consent and no per-app providers → simple (non-federated) login page.
    tokenStorage,
    allowDefaultPublic: false,
    anonymousScopes: ['anonymous'],
    // #468 — single-operator email opt-out + stable anonymous subject.
    requireEmail,
    anonymousSubject: 'local-operator',
    ...(apiKeyLoginFields && {
      login: { fields: { apiKey: { type: 'password' as const, label: 'API Key', required: true } } },
    }),
    ...(usernameLogin && {
      login: { fields: { username: { type: 'text' as const, label: 'Username', required: true } } },
      authenticate: async (input: { fields: Record<string, string> }) => ({
        ok: true as const,
        sub: input.fields['username'],
      }),
    }),
    ...(clientCredentials && { clientCredentials: true }),
  },
  transport: {
    protocol: {
      sse: true,
      streamable: true,
      json: true,
      stateless: false,
      legacy: false,
      strictSession: false,
    },
  },
})
export default class Server {}
