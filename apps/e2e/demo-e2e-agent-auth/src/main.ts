/**
 * A local-mode authorization server for agents (#1614). IDP_JWKS (the enterprise identity provider's public keys,
 * JSON) adds an `id-jag` entry to auth.assertionGrants for `enterprise-agent`, which authenticates with AGENT_SECRET
 * and may also use the client_credentials grant; the identity provider may name the tenant `acme`, the caller's
 * tenant. The issuer is pinned: FRONTMCP_PUBLIC_URL when set, else local.issuer on localhost, unless ISSUER_PIN=off
 * (then FRONTMCP_ALLOWED_HOSTS names the addresses). HOST_CHECK=off turns DNS-rebinding protection off. People sign
 * in as the `username` they type. DPoP-bound tokens are on; DPOP_REQUIRED=1 refuses bearer tokens. WAG_PLATFORM
 * (the base URL of a workload identity platform) adds the wag entries of its issuers, and with IDP_JWKS a wag entry on
 * the identity provider's issuer and an id-jag-only partner issuer. ASSISTANTS (the base URL of a server that publishes
 * their documents) adds the id-jag entries of two customers' assistants, clients known by the URL of their document.
 */
import type { AssertionGrantEntry } from '@frontmcp/auth';
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ChatApp } from './apps/chat';

const port = parseInt(process.env['PORT'] ?? '50720', 10);
const idpJwks = process.env['IDP_JWKS'];
const wagPlatform = process.env['WAG_PLATFORM'];
const assistants = process.env['ASSISTANTS'];
const publicUrlPinned = !!process.env['FRONTMCP_PUBLIC_URL'];
const localIssuerPinned = !publicUrlPinned && process.env['ISSUER_PIN'] !== 'off';
const IDP_ISSUER = 'https://idp.agent-auth.example.test';

function idJagEntries(jwks: string): AssertionGrantEntry[] {
  const entries: AssertionGrantEntry[] = [
    { profile: 'id-jag', id: 'agent-auth-idp', issuer: IDP_ISSUER, jwks: JSON.parse(jwks), tenants: ['acme'] },
  ];
  if (wagPlatform) {
    entries.push(
      { profile: 'wag', id: 'idp-workloads', issuer: IDP_ISSUER, jwks: JSON.parse(jwks), scopes: ['chat.read'] },
      {
        profile: 'id-jag',
        id: 'partner-idp',
        issuer: 'https://partner-idp.agent-auth.example.test',
        jwks: JSON.parse(jwks),
        subjectPrefix: 'partner:',
        tenants: ['partner'],
      },
    );
  }
  return entries;
}

/** The wag entries of a workload identity platform whose issuers live under `platform`/issuers/. */
function wagEntries(platform: string): AssertionGrantEntry[] {
  const issuer = (name: string) => `${platform}/issuers/${name}`;
  const keys = (name: string) => ({ issuer: issuer(name), jwksUri: `${issuer(name)}/jwks`, allowLoopback: true });
  return [
    {
      profile: 'wag',
      id: 'platform-x',
      issuer: issuer('iss_x'),
      discovery: true,
      allowLoopback: true,
      scopes: ['chat.read', 'chat.history'],
    },
    { profile: 'wag', id: 'platform-y', ...keys('iss_y'), scopes: ['chat.read'], maxAgents: 1 },
    { profile: 'wag', id: 'team-a', ...keys('shared'), match: { claim: 'tenant', value: 'a' }, tenant: 'a' },
    { profile: 'wag', id: 'team-b', ...keys('shared'), match: { claim: 'tenant', value: 'b' }, tenant: 'b' },
    { profile: 'wag', id: 'accounts', ...keys('accounts'), audTenants: { 'acct-1': 'acme', 'acct-2': 'globex' } },
    { profile: 'wag', id: 'denied', ...keys('denied'), policy: () => false },
    { profile: 'wag', id: 'moved', ...keys('moved') },
  ];
}

/** Two workspaces of one chat platform, and an assistant of the first one's customer: `acme` twice, and `globex`. */
function assistantEntries(base: string): AssertionGrantEntry[] {
  const entry = (id: string, issuer: string, tenant: string): AssertionGrantEntry => ({
    profile: 'id-jag',
    id,
    issuer: `${base}/${issuer}`,
    discovery: true,
    subjectPrefix: `${id}:`,
    tenant,
    organization: tenant,
  });
  return [
    entry('acme-chat', 'chat/issuers/ws_acme', 'acme'),
    entry('globex-chat', 'chat/issuers/ws_globex', 'globex'),
    entry('acme-assistant', 'assistant/issuers/org_acme', 'acme'),
  ];
}

function assertionGrantIssuers(): AssertionGrantEntry[] | undefined {
  const issuers = [
    ...(idpJwks ? idJagEntries(idpJwks) : []),
    ...(wagPlatform ? wagEntries(wagPlatform) : []),
    ...(assistants ? assistantEntries(assistants) : []),
  ];
  return issuers.length > 0 ? issuers : undefined;
}

const grantIssuers = assertionGrantIssuers();

@FrontMcp({
  info: { name: 'Demo E2E Agent Auth', version: '0.1.0' },
  apps: [ChatApp],
  logging: { level: LogLevel.Warn },
  http: {
    port,
    ...(process.env['HOST_CHECK'] === 'off' && { security: { dnsRebindingProtection: { enabled: false } } }),
  },
  throttle: { enabled: true },
  authorities: { claimsMapping: { roles: 'roles' } },
  auth: {
    mode: 'local',
    ...(localIssuerPinned && { local: { issuer: `http://localhost:${port}` } }),
    allowedScopes: ['chat.read', 'chat.history'],
    clientCredentials: true,
    tenant: 'tenant',
    // Clients, sign-ins and most grants here name no tenant
    tenantRequired: false,
    dpop: { required: process.env['DPOP_REQUIRED'] === '1' },
    ...(grantIssuers && { assertionGrants: { issuers: grantIssuers } }),
    // The assistants' documents are on this machine, and one of them signs for the token endpoint, as ChatGPT does
    ...(assistants && {
      cimd: { security: { blockPrivateIPs: false, allowInsecureForTesting: true } },
      clientAssertions: { tokenEndpointAudienceClients: [`${assistants}/chat/`] },
    }),
    secureStore: { scope: 'user' },
    login: { fields: { username: { type: 'text', label: 'Username', required: true } } },
    authenticate: async (input) => ({ ok: true, sub: input.fields['username'] }),
    dcr: {
      clients: [
        {
          clientId: 'enterprise-agent',
          clientSecret: process.env['AGENT_SECRET'] ?? 'agent-auth-e2e-value',
          tokenEndpointAuthMethod: 'client_secret_basic',
          grantTypes: ['urn:ietf:params:oauth:grant-type:jwt-bearer', 'client_credentials'],
          scope: 'chat.read',
        },
        { clientId: 'desk-app', redirectUris: ['http://127.0.0.1:5555/cb'] },
      ],
    },
  },
})
export default class Server {}
