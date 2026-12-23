/**
 * The confirmation code of the `this.credentials` connect page (#1694, #1849): what a client that opens pages and one
 * that shows forms are answered with, and what the page takes, when no signed-in browser binds its links
 * (`auth.connect.requireSignedInBrowser: false`).
 */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { codeInputName, disposeServers, httpGet, postForm } from '../../../__test-utils__/helpers/oauth-flow.helpers';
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
import { type LocalPrimaryAuth } from '../../instances/instance.local-primary-auth';

const HOST = 'desk.example.com';
const ORIGIN = `http://${HOST}`;

@Tool({ name: 'crm_contact', inputSchema: {}, authProviders: ['crm'] })
class CrmContactTool extends ToolContext {
  async execute() {
    const key = (await this.credentials.get('crm'))?.secret ?? '';
    return { keyEndsWith: key.slice(-4) };
  }
}

@Tool({ name: 'voucher_status', inputSchema: {}, authProviders: ['confirmationCode'] })
class VoucherStatusTool extends ToolContext {
  async execute() {
    return { voucher: (await this.credentials.get('confirmationCode'))?.secret };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [CrmContactTool, VoucherStatusTool] })
class DeskApp {}

const warnings: string[] = [];

@LogTransport({ name: 'ConnectCodeNotices', description: 'Keeps the warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) warnings.push(record.message);
  }
}

describe('the confirmation code of the this.credentials connect page', () => {
  const servers: TestFetchServer[] = [];
  const authenticate = jest.fn(async ({ fields }: { fields: Record<string, string> }) => ({
    ok: true,
    sub: 'olivia',
    credentials: [{ key: 'crm', secret: fields['apiKey'] }],
  }));

  beforeEach(() => authenticate.mockClear());
  afterAll(() => disposeServers(servers));

  async function deskServer(
    connect: Record<string, unknown> = {},
    elicitation = true,
    overrides: Record<string, unknown> = {},
  ): Promise<TestFetchServer> {
    const server = await createTestFetchServer({
      info: { name: 'connect-code', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
      auth: {
        mode: 'local',
        connect: { requireSignedInBrowser: false, ...connect },
        login: { fields: { apiKey: { type: 'password', label: 'CRM key', required: true } } },
        authenticate,
        ...overrides,
      },
      ...(elicitation && { elicitation: { enabled: true } }),
    } as unknown as FrontMcpConfigInput);
    servers.push(server);
    return server;
  }

  function tokenFor(server: TestFetchServer, sub: string): Promise<string> {
    const auth = server.instance.getScopes()[0].auth as unknown as LocalPrimaryAuth;
    return auth.signAccessToken({ sub, subjectOrigin: 'server' } as never, ['openid'], ORIGIN, undefined, ORIGIN);
  }

  async function callContact(
    server: TestFetchServer,
    token: string,
    elicitation?: Record<string, unknown>,
    retry: Record<string, unknown> = {},
    name = 'crm_contact',
  ): Promise<JsonRpcMessage> {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name, arguments: {}, ...retry },
      {
        headers: { host: HOST, authorization: `Bearer ${token}` },
        ...(elicitation && { capabilities: { elicitation } }),
      },
    );
    return message;
  }

  type Asked = [key: string, request: { params: { mode: string; url?: string; message: string } }];
  const askedOf = (message: JsonRpcMessage) =>
    Object.entries(message.result?.['inputRequests'] as Record<string, Asked[1]>)[0];
  const codeOf = (text: string) => text.match(/confirmation code: ([0-9A-Z]{4}-[0-9A-Z]{4})/)?.[1] ?? '';
  const authUrlOf = (message: JsonRpcMessage) =>
    (message.result?.['_meta'] as { authUrl?: string } | undefined)?.authUrl;

  async function pageOf(server: TestFetchServer, link: string): Promise<string> {
    const { pathname, search } = new URL(link);
    return (await httpGet(server.handler, `${pathname}${search}`, HOST)).text();
  }

  async function submit(server: TestFetchServer, link: string, apiKey: string, code: string): Promise<string> {
    const token = new URL(link).searchParams.get('token') ?? '';
    const form = { token, apiKey, [codeInputName(await pageOf(server, link)) ?? '']: code };
    return (await postForm(server.handler, '/oauth/connect', form, HOST)).text();
  }

  it('comes with the page a client is asked to open, and the page takes a value with it', async () => {
    const server = await deskServer();
    const token = await tokenFor(server, 'olivia');
    const [key, { params }] = askedOf(await callContact(server, token, { url: {} }));
    const link = params.url ?? '';
    const code = codeOf(params.message);

    const pageHtml = await pageOf(server, link);
    const withoutCode = await submit(server, link, 'crm_olivia_0l1v', '');

    expect(key).toBe('connect-crm');
    expect(codeInputName(pageHtml)).toBeDefined();
    expect(withoutCode).toContain('The confirmation code does not match this link.');
    expect(authenticate).not.toHaveBeenCalled();
    expect(await submit(server, link, 'crm_olivia_0l1v', code.toLowerCase())).toContain('is now connected');
    expect(authenticate).toHaveBeenCalledWith(
      expect.objectContaining({ fields: { apiKey: 'crm_olivia_0l1v' } }),
      expect.anything(),
    );
    expect((await callContact(server, token)).result?.['structuredContent']).toEqual({ keyEndsWith: '0l1v' });
  });

  it.each([
    [
      'a sign-in field',
      'crm_contact',
      { login: { fields: { confirmationCode: { type: 'text', label: 'Voucher', required: true } } } },
    ],
    ['the credential', 'voucher_status', { login: undefined }],
  ])('has an input apart from %s that is itself named confirmationCode', async (_name, tool, overrides) => {
    const server = await deskServer({}, true, overrides);
    const [, { params }] = askedOf(await callContact(server, await tokenFor(server, 'vera'), { url: {} }, {}, tool));
    const link = params.url ?? '';
    const pageHtml = await pageOf(server, link);
    const [codeInput, valueInput] = [...pageHtml.matchAll(/<input type="(?:text|password)"[^>]*? name="([^"]+)"/g)].map(
      ([, inputName]) => inputName,
    );

    const form = {
      token: new URL(link).searchParams.get('token') ?? '',
      [codeInput]: codeOf(params.message),
      [valueInput]: 'voucher_v3ra',
    };
    await postForm(server.handler, '/oauth/connect', form, HOST);

    expect(valueInput).toBe('confirmationCode');
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(authenticate.mock.calls[0][0].fields).toEqual({ confirmationCode: 'voucher_v3ra' });
  });

  it('is shown in a form to a client without URL elicitation, before the model gets the link it opens', async () => {
    const server = await deskServer();
    const token = await tokenFor(server, 'uma');
    const first = await callContact(server, token, { form: {} });
    const [key, { params }] = askedOf(first);
    const code = codeOf(params.message);

    const answered = await callContact(
      server,
      token,
      { form: {} },
      {
        inputResponses: { [key]: { action: 'accept', content: {} } },
        requestState: first.result?.['requestState'],
      },
    );
    const link = authUrlOf(answered) ?? '';

    expect(params.mode).toBe('form');
    expect(JSON.stringify(first.result)).not.toContain('/oauth/connect');
    expect(answered.result?.['isError']).toBe(true);
    expect(JSON.stringify(answered.result)).not.toContain(code);
    expect(await submit(server, link, 'crm_uma_um4a', code)).toContain('is now connected');
    expect((await callContact(server, token)).result?.['structuredContent']).toEqual({ keyEndsWith: 'um4a' });
  });

  it('is not asked for with connect.confirmationCode: false, nor where the signed-in browser binds the link', async () => {
    for (const connect of [{ confirmationCode: false }, { requireSignedInBrowser: true }]) {
      const server = await deskServer(connect);
      const message = await callContact(server, await tokenFor(server, 'rory'));

      expect(authUrlOf(message)).toContain('/oauth/connect?token=');
      expect(JSON.stringify(message.result)).not.toMatch(/confirmation code/i);
    }
  });

  it('is named by a startup warning when it is turned off, or when elicitation is not enabled', async () => {
    const noticesOf = async (connect: Record<string, unknown>, elicitation = true) => {
      warnings.length = 0;
      await deskServer(connect, elicitation);
      return warnings.filter((line) => line.includes('confirmation'));
    };

    expect(await noticesOf({ confirmationCode: false })).toEqual([
      expect.stringContaining('auth.connect.confirmationCode is false'),
    ]);
    expect(await noticesOf({}, false)).toEqual([
      expect.stringMatching(
        /^.*connect links of this\.credentials ask for a confirmation code.*elicitation: \{ enabled/,
      ),
    ]);
    expect(await noticesOf({})).toEqual([]);
    expect(await noticesOf({ requireSignedInBrowser: true }, false)).toEqual([]);
  });
});
