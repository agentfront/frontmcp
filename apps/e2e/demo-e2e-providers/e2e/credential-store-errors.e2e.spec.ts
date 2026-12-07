/**
 * `authProvidersVault.onStoreError` on a real server whose vault store fails on demand (#1676): with `'fail'`, a store
 * read error answers CREDENTIAL_STORE_UNAVAILABLE without running the factory, a write error answers it without handing
 * out the credential, and neither the answer nor the log carries the store's error; by default the factory runs again.
 */
import { expect, McpTestClient, TestServer } from '@frontmcp/testing';

import { STORE_SECRET } from '../src/apps/credential-store-errors';

async function start(onStoreError: 'fail' | 'reacquire') {
  const server = await TestServer.start({
    command: 'npx tsx apps/e2e/demo-e2e-providers/src/credential-store-errors.main.ts',
    project: 'demo-e2e-providers',
    env: { ON_STORE_ERROR: onStoreError, FRONTMCP_LOG_LEVEL: 'info', VAULT_SECRET: 'store-errors-e2e-vault-secret' },
    startupTimeout: 60000,
    debug: process.env['DEBUG'] === '1',
  });
  const client = await McpTestClient.create({
    baseUrl: server.info.baseUrl,
    transport: 'streamable-http',
  }).buildAndConnect();
  return { server, client };
}

function textOf(result: { raw: { content?: unknown } }): string {
  const [first] = (result.raw.content ?? []) as Array<{ text?: string }>;
  return first?.text ?? '';
}

async function factoryRunsOn(client: McpTestClient): Promise<number> {
  return JSON.parse(textOf(await client.tools.call('factory-runs', {}))).factoryRuns;
}

describe("onStoreError: 'fail'", () => {
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    ({ server, client } = await start('fail'));
  }, 90000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
  });

  it('answers a store read error as retryable, names the store, and never runs the factory', async () => {
    await client.tools.call('break-store', { fail: 'read' });

    const result = await client.tools.call('read-credential', {});

    expect(result).toBeError();
    const meta = result.raw._meta as Record<string, unknown>;
    expect(meta).toMatchObject({
      code: 'CREDENTIAL_STORE_UNAVAILABLE',
      provider: 'crm',
      store: 'adapter',
      operation: 'read',
      retryable: true,
    });
    expect(textOf(result)).toBe(
      `The credential store (adapter) could not be read for auth provider "crm". Retry shortly (error ID: ${meta['errorId']})`,
    );
    expect(await factoryRunsOn(client)).toBe(0);
    expect(JSON.stringify(result.raw)).not.toContain(STORE_SECRET);
    const logs = server.getLogs().join('\n');
    expect(logs).toContain(`[${meta['errorId']}]`);
    expect(logs).toContain('ECONNREFUSED');
    expect(logs).toContain('"type":"store-error"');
    expect(logs).not.toContain(STORE_SECRET);
  });

  it('answers a store write error without handing out the credential the factory gave', async () => {
    await client.tools.call('break-store', { fail: 'write' });

    const result = await client.tools.call('read-credential', {});

    expect(result).toBeError();
    expect(result.raw._meta).toMatchObject({ code: 'CREDENTIAL_STORE_UNAVAILABLE', operation: 'write' });
    expect(textOf(result)).toContain('could not be written for auth provider "crm"');
    expect(await factoryRunsOn(client)).toBe(1);
    expect(server.getLogs().join('\n')).not.toContain(STORE_SECRET);
  });

  it('answers the credential once the store works again', async () => {
    await client.tools.call('break-store', { fail: 'none' });

    const result = await client.tools.call('read-credential', {});

    expect(result).toBeSuccessful();
    expect(JSON.parse(textOf(result))).toEqual({ found: true, factoryRuns: 2 });
  });
});

describe("onStoreError: 'reacquire' (default)", () => {
  let server: TestServer;
  let client: McpTestClient;

  beforeAll(async () => {
    ({ server, client } = await start('reacquire'));
  }, 90000);

  afterAll(async () => {
    await client?.disconnect();
    await server?.stop();
  });

  it('runs the factory again when the store cannot be read', async () => {
    await client.tools.call('break-store', { fail: 'read' });

    const result = await client.tools.call('read-credential', {});

    expect(result).toBeSuccessful();
    expect(JSON.parse(textOf(result))).toEqual({ found: true, factoryRuns: 1 });
    expect(server.getLogs().join('\n')).not.toContain(STORE_SECRET);
  });
});
