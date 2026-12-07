// A local-mode server whose providers revoke upstream with onRevoke, on a SQLite vault and a credential source that
// keeps one credential (e2e/local-auth-upstream-revoke.e2e.spec.ts). REVOCATION_URL is the spec's fake RFC 7009 endpoint.
import type { Credential, CredentialRevokeContext, CredentialSource } from '@frontmcp/auth';
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { NOTES_SOURCE_TOKEN, UpstreamRevokeApp } from './apps/upstream-revoke';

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

const keptBySource = new Map([['notes', NOTES_SOURCE_TOKEN]]);
const source: CredentialSource = {
  get: async ({ provider: name }) => {
    const token = keptBySource.get(name);
    return token ? { type: 'bearer', token } : null;
  },
  delete: async ({ provider: name }) => void keptBySource.delete(name),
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
    ],
  },
  transport: {
    protocol: { sse: true, streamable: true, json: true, stateless: false, legacy: false, strictSession: false },
  },
})
export default class Server {}
