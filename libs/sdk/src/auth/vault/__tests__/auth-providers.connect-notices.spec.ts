/** What the startup log says about connect links that no signed-in browser binds to their user. */
import 'reflect-metadata';

import { type AuthProvidersVaultOptions } from '@frontmcp/auth';

import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

@Tool({ name: 'crm_contact', inputSchema: {}, authProviders: ['crm'] })
class CrmContactTool extends ToolContext {
  async execute() {
    return {};
  }
}

@App({ id: 'desk', name: 'Desk', tools: [CrmContactTool] })
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'ConnectNotices', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

const transparent = { mode: 'transparent', provider: 'https://idp.example.com', requireAudience: false };
const elicitation = { enabled: true };

async function noticesOf(
  config: Record<string, unknown>,
  vault: Partial<AuthProvidersVaultOptions> = {},
): Promise<string[]> {
  warnings.length = 0;
  const server = await FrontMcpInstance.createDirect({
    info: { name: 'connect-notices', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
    authProvidersVault: {
      ...vault,
      providers: [
        {
          name: 'crm',
          scope: 'user',
          loading: 'lazy',
          origins: ['https://crm.example.com'],
          factory: async () => null,
          connect: { verify: async () => ({ ok: false, message: 'no' }) },
        },
      ],
    },
    ...config,
  } as unknown as FrontMcpConfigInput);
  await server.dispose();
  return warnings.filter((line) => line.includes('confirmation'));
}

describe('the startup notice on connect links without a signed-in browser', () => {
  it('says that confirmationCode: false lets whoever opens a link connect a credential', async () => {
    expect(await noticesOf({ auth: transparent, elicitation }, { confirmationCode: false })).toEqual([
      expect.stringContaining('authProvidersVault.confirmationCode is false'),
    ]);
  });

  it('says that the code needs elicitation when the server does not enable it', async () => {
    expect(await noticesOf({ auth: transparent })).toEqual([
      expect.stringContaining('Set elicitation: { enabled: true }'),
    ]);
  });

  it('says that an older client is shown no code when the server keeps no sessions', async () => {
    const transport = { protocol: 'stateless-api' };
    expect(await noticesOf({ auth: transparent, elicitation, transport })).toEqual([
      expect.stringContaining("without sessions (transport.protocol: 'stateless-api') only a client of protocol"),
    ]);
    expect(await noticesOf({ auth: transparent, transport })).toEqual([
      expect.stringContaining('Set elicitation: { enabled: true }'),
    ]);
  });

  it('says nothing when a client can show the code, in local mode, or in public mode', async () => {
    expect(await noticesOf({ auth: transparent, elicitation })).toEqual([]);
    expect(await noticesOf({ auth: { mode: 'local' } }, { confirmationCode: false })).toEqual([]);
    expect(await noticesOf({ auth: { mode: 'public' } })).toEqual([]);
  });
});
