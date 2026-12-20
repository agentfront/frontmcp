/**
 * Apps that each sign users in with their own local auth and keep sign-ins and users' secrets in one shared SQLite
 * store. The logins name the same subject, so only the app tells the people apart. Ledger reads a tenant claim its
 * tokens leave out, and keeps the credential its sign-in returns.
 */
import { App } from '@frontmcp/sdk';

import ReadCredentialTool from '../notes/tools/read-credential.tool';
import SecretTool from '../secure-store/tools/secret-tool';

const SUBJECT = 'user-1042';
const STORE_PATH = process.env['SPLIT_STORE_PATH'] ?? '/tmp/frontmcp-split-store-e2e';

function ownAuth(apiKey: string) {
  return {
    mode: 'local' as const,
    // The e2e specs sign in with ad-hoc client ids that aren't registered.
    requireRegisteredClients: false,
    allowDefaultPublic: false,
    tokenStorage: { sqlite: { path: `${STORE_PATH}.tokens` } },
    secureStore: { sqlite: { path: `${STORE_PATH}.secrets` }, scope: 'user' as const },
    login: { fields: { apiKey: { type: 'password' as const, label: 'API Key', required: true } } },
    authenticate: async (input: { fields: Record<string, string | undefined> }) =>
      input.fields['apiKey'] === apiKey
        ? { ok: true as const, sub: SUBJECT }
        : { ok: false as const, message: 'Invalid API key', retryField: 'apiKey' },
  };
}

@App({ id: 'desk', name: 'Desk', auth: ownAuth('sk-desk'), tools: [SecretTool] })
export class DeskApp {}

@App({ id: 'payroll', name: 'Payroll', auth: ownAuth('sk-payroll'), tools: [SecretTool] })
export class PayrollApp {}

@App({
  id: 'ledger',
  name: 'Ledger',
  auth: {
    ...ownAuth('sk-ledger'),
    tenant: 'org_id',
    // Its tokens name no tenant: served without one
    tenantRequired: false,
    authenticate: async (input: { fields: Record<string, string | undefined> }) =>
      input.fields['apiKey'] === 'sk-ledger'
        ? { ok: true as const, sub: SUBJECT, credentials: [{ key: 'ledger', secret: 'synthetic-ledger-secret' }] }
        : { ok: false as const, message: 'Invalid API key', retryField: 'apiKey' },
  },
  tools: [ReadCredentialTool],
})
export class LedgerApp {}
