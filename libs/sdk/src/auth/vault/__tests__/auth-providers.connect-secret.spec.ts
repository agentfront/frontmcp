/**
 * The secret of connect links on a transparent server, which takes a JWT_SECRET of any length: another instance opens a
 * link that was signed with 32 bytes or more, and a shorter one is not used as a key.
 */
import 'reflect-metadata';

import { type CredentialProviderConfig } from '@frontmcp/auth';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers, httpGet } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import {
  App,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
  type LogRecord,
} from '../../../common';
import { getRequestStateKeySource, resetRequestStateKey } from '../../../transport/mcp-20260728/request-state';

@Tool({ name: 'crm_contact', inputSchema: {}, authProviders: ['crm'] })
class CrmContactTool extends ToolContext {
  async execute() {
    return { connected: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [CrmContactTool] })
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'WarningCapture', description: 'Keeps the warnings' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.levelName === 'warn') warnings.push(record.message);
  }
}

const HOST = 'desk.example.com';
const RESOURCE = `http://${HOST}`;
const crm: CredentialProviderConfig = {
  name: 'crm',
  scope: 'user',
  loading: 'lazy',
  factory: async () => null,
  connect: { label: 'CRM API key', verify: async () => ({ ok: false, message: 'not used' }) },
};

describe('the connect links of two instances', () => {
  const NAMES = ['JWT_SECRET', 'VAULT_SECRET'];
  const saved = new Map(NAMES.map((name) => [name, process.env[name]]));
  const servers: TestFetchServer[] = [];
  let issuer: TestJwtIssuer;

  beforeAll(async () => {
    issuer = await createTestJwtIssuer();
  });

  beforeEach(() => {
    for (const name of NAMES) delete process.env[name];
    warnings.length = 0;
    resetRequestStateKey();
  });

  afterEach(async () => {
    await disposeServers(servers.splice(0));
    resetRequestStateKey();
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  async function instance(): Promise<TestFetchServer> {
    const server = await createTestFetchServer({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      logging: { enableConsole: false, transports: [WarningCapture] },
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        expectedAudience: RESOURCE,
      } as NonNullable<FrontMcpConfigInput['auth']>,
      authProvidersVault: { confirmationCode: false, providers: [crm] },
    });
    servers.push(server);
    return server;
  }

  /** Whether each of two instances opens the link the first one made. */
  async function opens(): Promise<boolean[]> {
    const [first, second] = [await instance(), await instance()];
    const headers = { host: HOST, authorization: `Bearer ${await issuer.sign({ aud: RESOURCE }, 'ada')}` };
    const call = { name: 'crm_contact', arguments: {} };
    const { message } = await rpc20260728(first.handler, 'tools/call', call, { headers });
    const { authUrl } = message.result?.['_meta'] as { authUrl: string };
    const pages = [first, second].map(async ({ handler }) => {
      const page = await httpGet(handler, authUrl.slice(RESOURCE.length), HOST);
      return (await page.text()).includes('CRM API key');
    });
    return Promise.all(pages);
  }

  const aboutTheSecret = () => warnings.filter((warning) => warning.includes('JWT_SECRET'));

  it('open on both with a JWT_SECRET of 32 bytes', async () => {
    process.env['JWT_SECRET'] = 'a-made-up-secret-of-32-bytes-or-so';

    await expect(opens()).resolves.toEqual([true, true]);
    expect(getRequestStateKeySource()).toBe('JWT_SECRET');
    expect(aboutTheSecret()).toEqual([]);
  });

  it('open only where they were made with a shorter one, which one warning tells', async () => {
    process.env['JWT_SECRET'] = 'under-32-bytes';

    await expect(opens()).resolves.toEqual([true, false]);
    expect(getRequestStateKeySource()).toBe('per-process');
    expect(aboutTheSecret()).toEqual([expect.stringContaining('JWT_SECRET is under 32 bytes')]);
  });

  it('open on both with a VAULT_SECRET beside a shorter one', async () => {
    process.env['JWT_SECRET'] = 'under-32-bytes';
    process.env['VAULT_SECRET'] = 'a-made-up-vault-secret';

    await expect(opens()).resolves.toEqual([true, true]);
    expect(aboutTheSecret()).toEqual([]);
  });
});
