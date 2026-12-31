/**
 * A server names a sign-in extension in its capabilities only when its own authorization server redeems the grant for
 * the address that was asked, and then its metadata has everything the extension needs.
 */
import { randomUUID } from 'node:crypto';

import { announcedAt, ENTERPRISE, MACHINES } from './support/mcp-request';
import { accessTokenOf, askForToken, startMcpServer, type McpServer } from './support/mcp-server';
import { ruleTest } from './support/rules';

const SECRET = randomUUID();

const robot = {
  clientId: 'robot',
  clientSecret: SECRET,
  tokenEndpointAuthMethod: 'client_secret_post',
  grantTypes: ['client_credentials'],
  scope: 'chat.read',
};
const enterprise = {
  issuers: [{ profile: 'id-jag', id: 'workforce', issuer: 'https://idp.example.test', jwks: { keys: [] } }],
};

let both: McpServer;

async function robotToken(server: McpServer): Promise<string> {
  const form = { grant_type: 'client_credentials', client_id: 'robot', client_secret: SECRET };
  return accessTokenOf(await askForToken(server.tokenEndpoint, form));
}

beforeAll(async () => {
  both = await startMcpServer({ dcr: { clients: [robot] }, assertionGrants: enterprise });
});

afterAll(() => both?.stop());

ruleTest('1.7', 'names both extensions when the server redeems both grants', async () => {
  const extensions = { [MACHINES]: {}, [ENTERPRISE]: {} };
  expect(await announcedAt(both.url, await robotToken(both))).toEqual([extensions, extensions]);
});

it('has the metadata that both extensions need [1.8]', () => {
  expect(both.metadata).toMatchObject({
    grant_types_supported: expect.arrayContaining([
      'client_credentials',
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    ]),
    authorization_grant_profiles_supported: ['urn:ietf:params:oauth:grant-profile:id-jag'],
    token_endpoint_auth_methods_supported: expect.arrayContaining(['client_secret_basic', 'private_key_jwt']),
    token_endpoint_auth_signing_alg_values_supported: expect.arrayContaining(['ES256', 'RS256']),
  });
});

ruleTest('1.7', 'names the one extension of a server that takes machines only', async () => {
  const machines = await startMcpServer({ dcr: { clients: [robot] } });
  try {
    expect(await announcedAt(machines.url, await robotToken(machines))).toEqual([
      { [MACHINES]: {} },
      { [MACHINES]: {} },
    ]);
  } finally {
    await machines.stop();
  }
});

it('names none on a public server', async () => {
  const open = await startMcpServer({ mode: 'public' });
  try {
    expect(await announcedAt(open.url)).toEqual([{}, {}]);
  } finally {
    await open.stop();
  }
});
