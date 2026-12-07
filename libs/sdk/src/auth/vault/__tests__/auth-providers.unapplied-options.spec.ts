/**
 * Options of `authProvidersVault` that are accepted but not applied yet: a provider's `loading: 'eager'` and
 * `required` are named at startup, and the first `this.authProviders.get()` given `scopes` or `timeout` says they
 * changed nothing. The credential is acquired as without them.
 */
import 'reflect-metadata';

import { type CredentialProviderConfig } from '@frontmcp/auth';

import { App, LogLevel, LogTransport, LogTransportInterface, Tool, ToolContext, type LogRecord } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const factoryCalls: string[] = [];

@Tool({ name: 'read_crm', inputSchema: {} })
class ReadCrmTool extends ToolContext {
  async execute() {
    const credential = await this.authProviders.get('crm', { scopes: ['contacts:read'], timeout: 5 });
    return { token: (credential?.credential as { token?: string } | undefined)?.token ?? null };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ReadCrmTool] })
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'UnappliedOptionNotices', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

const provider = (name: string, extra: Partial<CredentialProviderConfig> = {}): CredentialProviderConfig => ({
  name,
  scope: 'global',
  loading: 'lazy',
  origins: ['https://api.example.com'],
  factory: async () => {
    factoryCalls.push(name);
    return { type: 'bearer', token: `${name}-token` };
  },
  ...extra,
});

let server: DirectMcpServer;

beforeAll(async () => {
  server = await FrontMcpInstance.createDirect({
    info: { name: 'unapplied-options', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    authProvidersVault: {
      redactToolResults: false,
      providers: [provider('crm', { loading: 'eager', required: true }), provider('billing')],
    },
  } as Parameters<typeof FrontMcpInstance.createDirect>[0]);
});

afterAll(async () => {
  await server.dispose();
});

describe('authProvidersVault options not applied yet', () => {
  it("names a provider's loading: 'eager' and required at startup, and no other provider", () => {
    const notices = warnings.filter((line) => line.includes('sets options not applied yet'));

    expect(notices).toEqual([expect.stringContaining('provider "crm" sets options not applied yet')]);
    expect(notices[0]).toContain("loading: 'eager'");
    expect(notices[0]).toContain('required');
    // An eager provider still loads on first access
    expect(factoryCalls).toEqual([]);
  });

  it('says once that get() applied neither scopes nor timeout, and acquires the credential as without them', async () => {
    const first = await server.callTool('read_crm', {});
    await server.callTool('read_crm', {});

    expect(first.structuredContent).toEqual({ token: 'crm-token' });
    expect(warnings.filter((line) => line.includes('given scopes or timeout'))).toHaveLength(1);
  });
});
