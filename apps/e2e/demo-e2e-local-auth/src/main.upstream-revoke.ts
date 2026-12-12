// A local-mode server whose providers revoke upstream with onRevoke, on a SQLite vault and a credential source that
// keeps one credential (e2e/local-auth-upstream-revoke.e2e.spec.ts). REVOCATION_URL is the spec's fake RFC 7009 endpoint.
// READ_ONLY_SOURCE=1 gives the credential source no delete(), and an expired `billing` credential with a refresh token.
// Else the source deletes conditionally (deleteIf()), and rotates `drive` once while its first revocation runs.
// UNLISTED_SOURCE=1 gives that source no listConnections().
import type {
  Credential,
  CredentialRevokeContext,
  CredentialSource,
  CredentialSourceListRequest,
  CredentialSourceRequest,
} from '@frontmcp/auth';
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import {
  ARCHIVE_SOURCE_TOKEN,
  BILLING_SOURCE_REFRESH_TOKEN,
  DRIVE_ROTATED_TOKEN,
  DRIVE_SOURCE_TOKEN,
  failingSourceReads,
  MAIL_WORK_SOURCE_TOKEN,
  NOTES_SOURCE_TOKEN,
  SHEETS_SOURCE_TOKEN,
  UpstreamRevokeApp,
} from './apps/upstream-revoke';

const port = parseInt(process.env['PORT'] ?? '3163', 10);
const revocationUrl = process.env['REVOCATION_URL'] ?? 'http://127.0.0.1:9/revoke';
const signInKeys = new Set(['sk-test-alice']);

/** Posts the credential's token to the fake revocation endpoint, as RFC 7009 asks; a non-2xx answer throws. */
async function revokeAt(credential: Credential, { provider, reason, signal }: CredentialRevokeContext): Promise<void> {
  const token =
    credential.type === 'oauth'
      ? (credential.refreshToken ?? credential.accessToken)
      : credential.type === 'bearer'
        ? credential.token
        : '';
  const response = await fetch(revocationUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, token_type_hint: 'refresh_token', provider, reason }).toString(),
    signal,
  });
  if (!response.ok) throw Object.assign(new Error(`revocation refused ${token}`), { status: response.status });
}

// Keyed `<provider>[:<connection>]`; it lists the connections it keeps, so revokeAll() revokes them upstream too
const keptBySource = new Map([
  ['notes', NOTES_SOURCE_TOKEN],
  ['mail:work', MAIL_WORK_SOURCE_TOKEN],
  ['drive', DRIVE_SOURCE_TOKEN],
  ['sheets', SHEETS_SOURCE_TOKEN],
  ['archive', ARCHIVE_SOURCE_TOKEN],
]);
const nameOf = (name: string, connection?: string) => (connection ? `${name}:${connection}` : name);
const readOnly = process.env['READ_ONLY_SOURCE'] === '1';
const unlisted = process.env['UNLISTED_SOURCE'] === '1';
const expiredBilling: Credential = {
  type: 'oauth',
  accessToken: 'billing-e2e-source-access-placeholder',
  refreshToken: BILLING_SOURCE_REFRESH_TOKEN,
  tokenType: 'Bearer',
  expiresAt: 1,
  scopes: [],
};
const source: CredentialSource = {
  get: async ({ provider: name, connection }) => {
    if (failingSourceReads.has(name)) throw new Error('the credential source is unavailable');
    if (readOnly && name === 'billing' && !connection) return expiredBilling;
    const token = keptBySource.get(nameOf(name, connection));
    return token ? { type: 'bearer', token } : null;
  },
  ...(!readOnly && {
    delete: async ({ provider: name, connection, allConnections }: CredentialSourceRequest) => {
      for (const kept of [...keptBySource.keys()]) {
        if (kept === nameOf(name, connection) || (allConnections && kept.startsWith(`${name}:`))) {
          keptBySource.delete(kept);
        }
      }
    },
    deleteIf: async ({ provider: name, connection }: CredentialSourceRequest, expected: Credential | null) => {
      const token = expected?.type === 'bearer' ? expected.token : undefined;
      if (keptBySource.get(nameOf(name, connection)) !== token) return false;
      keptBySource.delete(nameOf(name, connection));
      return true;
    },
  }),
  ...(!unlisted && {
    listConnections: async ({ provider: name }: CredentialSourceListRequest) =>
      [...keptBySource.keys()].filter((kept) => kept.startsWith(`${name}:`)).map((kept) => kept.slice(name.length + 1)),
  }),
};

const provider = (name: string) => ({
  name,
  scope: 'user' as const,
  loading: 'lazy' as const,
  origins: [`https://${name}.example.com`],
  factory: async () => null,
});

@FrontMcp({
  info: { name: 'Demo E2E Local Auth (upstream revoke)', version: '0.1.0' },
  apps: [UpstreamRevokeApp],
  logging: { level: LogLevel.Info },
  http: { port },
  auth: {
    mode: 'local',
    requireRegisteredClients: false,
    login: {
      title: 'Sign in with your API key',
      fields: { apiKey: { type: 'password', label: 'API Key', required: true } },
      subject: { fromField: 'apiKey', strategy: 'per-account' },
    },
    authenticate: async (input) =>
      signInKeys.has(input.fields['apiKey'] ?? '')
        ? { ok: true }
        : { ok: false, message: 'Invalid API key', retryField: 'apiKey' },
  },
  authProvidersVault: {
    audit: true,
    storage: { sqlite: { path: process.env['VAULT_SQLITE_PATH'] ?? '.frontmcp/upstream-revoke-e2e.sqlite' } },
    source,
    providers: [
      { ...provider('crm'), onRevoke: revokeAt },
      provider('jira'),
      { ...provider('ledger'), onRevoke: revokeAt, strictRevoke: true },
      { ...provider('wiki'), onRevoke: revokeAt },
      { ...provider('notes'), onRevoke: revokeAt },
      { ...provider('billing'), onRevoke: revokeAt },
      { ...provider('mail'), connections: true, onRevoke: revokeAt },
      { ...provider('sheets'), onRevoke: revokeAt },
      { ...provider('archive'), onRevoke: revokeAt, strictRevoke: true },
      {
        ...provider('drive'),
        // The source rotates its credential after FrontMCP read it, before FrontMCP deletes it
        onRevoke: async (credential: Credential, context: CredentialRevokeContext) => {
          await revokeAt(credential, context);
          if (keptBySource.get('drive') === DRIVE_SOURCE_TOKEN) keptBySource.set('drive', DRIVE_ROTATED_TOKEN);
        },
      },
    ],
  },
  transport: {
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
