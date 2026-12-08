/**
 * A credential factory, refresh or source that throws with a credential in its message (#1675): the client gets a
 * fixed message with an error ID, the server logs the error's name, code and status at info level and its message,
 * redacted, only at debug level.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

const FACTORY_SECRET = 'crm-e2e-factory-placeholder';
const SOURCE_SECRET = 'ledger-e2e-source-placeholder';
const REFRESH_SECRET = 'billing-e2e-refresh-placeholder';
const SECRETS = [FACTORY_SECRET, SOURCE_SECRET, REFRESH_SECRET];

async function start(logLevel: 'info' | 'debug') {
  const server = await TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-providers/src/credential-errors.main.ts',
    project: 'demo-e2e-providers',
    env: { FRONTMCP_LOG_LEVEL: logLevel },
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
  });
  const client = await McpTestClient.create({
    baseUrl: server.info.baseUrl,
    transport: 'streamable-http',
  }).buildAndConnect();
  return { server, client };
}

function expectNoSecret(text: string) {
  for (const secret of SECRETS) expect(text).not.toContain(secret);
}

describe('credential errors at info level', () => {
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    ({ server, client } = await start('info'));
  }, 90000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
  });

  it('answers a factory that throws with a fixed message and its error ID, and logs no message', async () => {
    const result = await client.tools.call('read-broken-credential', {});

    expect(result).toBeError();
    const meta = result.raw._meta as { code?: string; errorId?: string };
    expect(meta.code).toBe('CREDENTIAL_PROVIDER_FAILED');
    expect(result).toHaveTextContent(
      `The credential of auth provider "crm" could not be loaded (error ID: ${meta.errorId})`,
    );
    expectNoSecret(JSON.stringify(result.raw));
    const logs = server.getLogs().join('\n');
    expect(logs).toContain(`could not be loaded [${meta.errorId}]`);
    expect(logs).toContain('E_UPSTREAM');
    expectNoSecret(logs);
  });

  it('answers a source that throws the same way', async () => {
    const result = await client.tools.call('read-source-credential', {});

    expect(result).toBeError();
    expect(result).toHaveTextContent('authProvidersVault.source failed on the credential of auth provider "ledger"');
    expectNoSecret(JSON.stringify(result.raw));
    expectNoSecret(server.getLogs().join('\n'));
  });

  it('answers null for a refresh that throws, and logs no message', async () => {
    const result = await client.tools.call('refresh-credential', {});

    expect(result).toBeSuccessful();
    expect(result).toHaveTextContent('refresh failed');
    const logs = server.getLogs().join('\n');
    expect(logs).toContain('The credential of auth provider "billing" could not be refreshed');
    expectNoSecret(logs);
  });
});

describe('credential errors at debug level', () => {
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    ({ server, client } = await start('debug'));
  }, 90000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
  });

  it('logs the messages with the credential values redacted', async () => {
    await client.tools.call('read-broken-credential', {});
    await client.tools.call('read-source-credential', {});
    await client.tools.call('refresh-credential', {});

    const logs = server.getLogs().join('\n');
    expect(logs).toContain('CRM refused api_key=[REDACTED]');
    expect(logs).toContain('ledger store refused password=[REDACTED]');
    expect(logs).toContain('refresh of [REDACTED] refused');
    expectNoSecret(logs);
  });
});
