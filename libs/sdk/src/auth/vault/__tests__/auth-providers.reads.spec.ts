/**
 * A request reads the vault only for the credentials it uses (#1631): lazily, when a tool reads one with `get()`,
 * `headers()` or `this.fetch()` with `credentials`, at most once per provider, and never for a request that uses none.
 */
import 'reflect-metadata';

import { type CredentialProviderConfig } from '@frontmcp/auth';
import { MemoryStorageAdapter } from '@frontmcp/utils';

import { App, LogLevel, Tool, ToolContext } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@Tool({ name: 'crm_contact', inputSchema: {}, authProviders: ['crm'] })
class CrmContactTool extends ToolContext {
  async execute() {
    await this.authProviders.get('crm');
    await this.authProviders.headers('crm');
    const response = await this.fetch('https://crm.example/me', { credentials: { provider: 'crm' } });
    return { status: response.status };
  }
}

@Tool({ name: 'crm_and_billing', inputSchema: {} })
class CrmAndBillingTool extends ToolContext {
  async execute() {
    await this.authProviders.headers('crm');
    await this.authProviders.get('billing');
    await this.authProviders.get('crm');
    return { read: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool, CrmContactTool, CrmAndBillingTool] })
class DeskApp {}

const keyProvider = (name: string, scope: CredentialProviderConfig['scope']): CredentialProviderConfig => ({
  name,
  scope,
  loading: 'lazy',
  factory: async () => ({ type: 'api_key', key: `${name}-key`, headerName: 'X-Api-Key' }),
  origins: [`https://${name}.example`],
});

const alice = { authContext: { sessionId: 'alice-session', user: { sub: 'alice' } } };
const passThrough = globalThis.fetch;

let storage: MemoryStorageAdapter;
let server: DirectMcpServer;
let vaultReads: jest.SpyInstance;

beforeAll(() => {
  globalThis.fetch = jest.fn(async () => new Response('{}', { status: 200 })) as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = passThrough;
});

beforeEach(async () => {
  storage = new MemoryStorageAdapter({ enableSweeper: false });
  server = await FrontMcpInstance.createDirect({
    info: { name: 'vault-reads', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    authProvidersVault: {
      providers: [keyProvider('crm', 'user'), keyProvider('billing', 'global')],
      storage: { adapter: storage },
    },
  } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
  await server.callTool('crm_and_billing', {}, alice);
  vaultReads = jest.spyOn(storage, 'get');
});

afterEach(async () => {
  vaultReads.mockRestore();
  await server.dispose();
});

describe('vault reads per request', () => {
  it('are none for a tool that uses no credential', async () => {
    await server.callTool('ping', {}, alice);
    await server.callTool('ping', {}, alice);

    expect(vaultReads).not.toHaveBeenCalled();
  });

  it("are one for a provider the tool's authProviders check, get(), headers() and this.fetch() all read", async () => {
    expect((await server.callTool('crm_contact', {}, alice)).structuredContent).toEqual({ status: 200 });
    expect(vaultReads).toHaveBeenCalledTimes(1);
  });

  it('are one per provider a request reads, again in the next request', async () => {
    await server.callTool('crm_and_billing', {}, alice);
    const firstRequest = vaultReads.mock.calls.length;
    await server.callTool('crm_and_billing', {}, alice);

    expect({ firstRequest, twoRequests: vaultReads.mock.calls.length }).toEqual({ firstRequest: 2, twoRequests: 4 });
  });
});
