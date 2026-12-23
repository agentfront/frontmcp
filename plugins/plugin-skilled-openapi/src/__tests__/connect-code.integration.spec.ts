/**
 * An action whose credential the caller connects on a page that asks for a confirmation code
 * (`auth.connect.requireSignedInBrowser: false`), called through a real server by clients of both protocol eras: one
 * that shows forms is shown the code first, and the model then gets the link.
 */
import 'reflect-metadata';

import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';
import {
  App,
  connect,
  createWebFetchHandler,
  FrontMcpInstance,
  LogLevel,
  type CallToolResult,
  type DirectClient,
  type FrontMcpConfigInput,
} from '@frontmcp/sdk';

import { SkilledOpenApiPlugin } from '../index';

const ORIGIN = 'http://127.0.0.1';
const SERVICE_URL = 'https://203.0.113.10/v1';

const operation = (operationId: string, httpMethod: string, pathTemplate: string, authBindingRef: string) => ({
  operationId,
  serviceId: 'billing',
  httpMethod,
  pathTemplate,
  inputSchema: { type: 'object' },
  outputSchema: {},
  mapper: [],
  authBindingRef,
});

const bundle = {
  schemaVersion: 1,
  bundleId: 'acme:billing',
  version: '1.0.0',
  generatedAt: '2026-09-01T12:00:00.000Z',
  sourceDigest: '0'.repeat(64),
  services: [{ id: 'billing', baseUrl: SERVICE_URL }],
  authBindings: { none: { kind: 'none' }, account: { kind: 'bearer', vaultRef: 'billing-token' } },
  skills: [
    {
      id: 'account',
      name: 'account',
      description: 'Read the account and draft invoices.',
      instructions: '# Account',
      operationIds: ['getBalance', 'createDraft'],
    },
  ],
  operations: {
    getBalance: operation('getBalance', 'GET', '/balance', 'account'),
    createDraft: operation('createDraft', 'POST', '/drafts', 'none'),
  },
};

const DRAFT_THEN_BALANCE = "await callTool('createDraft', {}); return await callTool('getBalance', {});";

@App({ name: 'host' })
class HostApp {}

const sent: string[] = [];
const originalFetch = global.fetch;
const clients: DirectClient[] = [];

beforeAll(() => {
  global.fetch = (async (input: string | URL, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get('authorization');
    sent.push([init?.method ?? 'GET', new URL(String(input)).pathname, authorization].filter(Boolean).join(' '));
    return Response.json({ balance: 1250 });
  }) as typeof fetch;
});

afterAll(async () => {
  global.fetch = originalFetch;
  await Promise.all(clients.map((client) => client.close()));
});

beforeEach(() => {
  sent.length = 0;
});

function serverConfig(): FrontMcpConfigInput {
  return {
    info: { name: 'billing', version: '1.0.0' },
    apps: [HostApp],
    plugins: [
      SkilledOpenApiPlugin.init({
        source: { type: 'inline', content: bundle },
        dev: true,
        authProviders: { 'billing-token': 'billing' },
      }),
    ],
    elicitation: { enabled: true },
    auth: {
      mode: 'local',
      connect: { requireSignedInBrowser: false },
      login: { fields: { apiKey: { type: 'password', label: 'Billing key', required: true } } },
      authenticate: async ({ fields }: { fields: Record<string, string> }) => ({
        ok: true,
        sub: 'olivia',
        credentials: [{ key: 'billing', secret: fields['apiKey'] }],
      }),
    },
    logging: { level: LogLevel.Off },
  } as unknown as FrontMcpConfigInput;
}

const codeOf = (message = '') => /confirmation code: ([0-9A-Z]{4}-[0-9A-Z]{4})/.exec(message)?.[1] ?? '';
const linkOf = (result: CallToolResult) => String(result._meta?.['authUrl'] ?? '');
const textOf = (result: CallToolResult) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');

describe('a 2025-11-25 session whose caller has not connected the service', () => {
  type Answer = 'accept' | 'decline';

  async function clientOf(answer: Answer | undefined, user: string) {
    const shown: string[] = [];
    const client = await connect(serverConfig(), {
      session: { id: `${user}-session`, user: { sub: user } },
      ...(answer && {
        capabilities: { elicitation: { form: {} } },
        onElicitation: async (request) => {
          shown.push(`${request.mode}: ${request.message}`);
          return { action: answer };
        },
      }),
    });
    clients.push(client);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool(name, args)) as CallToolResult;
    return { call, shown };
  }

  it.each([
    ['execute_action', { actionId: 'getBalance' }],
    ['run_workflow', { script: "return await callTool('getBalance', {});" }],
  ])('is shown the code in a form before %s gives the model the link', async (tool, args) => {
    const { call, shown } = await clientOf('accept', 'olivia');

    const result = await call(tool, args);

    expect(shown).toEqual([expect.stringMatching(/^form: To connect billing .* confirmation code: /)]);
    expect(result.isError).toBe(true);
    expect(linkOf(result)).toContain('/oauth/connect?token=');
    expect(textOf(result)).toContain(linkOf(result));
    expect(JSON.stringify(result)).not.toContain(codeOf(shown[0]));
    expect(sent).toEqual([]);
  });

  it('gets no link when the user declines the code, or when the client shows no form, and is told what to do', async () => {
    for (const answer of ['decline', undefined] as const) {
      const { call } = await clientOf(answer, 'olivia');

      const result = await call('execute_action', { actionId: 'getBalance' });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('/oauth/connect');
      expect(textOf(result)).toContain('use one that supports elicitation');
    }
  });
});

describe('a 2026-07-28 client whose caller has not connected the service', () => {
  interface Answered extends CallToolResult {
    inputRequests?: Record<string, { params: { mode?: string; message: string } }>;
    requestState?: string;
  }

  let handler: (request: Request) => Promise<Response>;
  let token: string;

  beforeAll(async () => {
    const instance = await FrontMcpInstance.createForGraph(serverConfig());
    const [scope] = instance.getScopes();
    handler = createWebFetchHandler(scope as Parameters<typeof createWebFetchHandler>[0]);
    const auth = scope.auth as unknown as { signAccessToken(...args: unknown[]): Promise<string> };
    const user = { sub: 'olivia', subjectOrigin: 'server' };
    token = await auth.signAccessToken(user, ['openid'], ORIGIN, undefined, ORIGIN);
  });

  async function call(name: string, args: Record<string, unknown>, retry: object = {}): Promise<Answered> {
    const response = await handler(
      new Request(`${ORIGIN}/`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'mcp-protocol-version': PROTOCOL_2026_07_28,
          'mcp-method': 'tools/call',
          'mcp-name': name,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            ...retry,
            _meta: {
              [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
              [MCP_20260728_META.clientInfo]: { name: 'spec-client', version: '1.0.0' },
              [MCP_20260728_META.clientCapabilities]: { elicitation: { form: {} } },
            },
          },
        }),
      }),
    );
    return ((await response.json()) as { result: Answered }).result;
  }

  it('is shown the code first, and its retry gets the link of that code, with nothing sent to the API again', async () => {
    const asked = await call('run_workflow', { script: DRAFT_THEN_BALANCE });
    const [[key, { params }] = ['', { params: { message: '' } }]] = Object.entries(asked.inputRequests ?? {});

    expect(codeOf(params.message)).not.toBe('');
    expect(asked).not.toHaveProperty('_meta.authUrl');
    expect(sent).toEqual(['POST /v1/drafts']);

    const answered = await call(
      'run_workflow',
      { script: DRAFT_THEN_BALANCE },
      { inputResponses: { [key]: { action: 'accept', content: {} } }, requestState: asked.requestState },
    );
    expect(answered.isError).toBe(true);
    expect(sent).toEqual(['POST /v1/drafts']);

    const page = await (await handler(new Request(linkOf(answered)))).text();
    const form = {
      token: new URL(linkOf(answered)).searchParams.get('token') ?? '',
      apiKey: 'olivia-billing-token',
      [/ name="(confirmationCode-[^"]+)"/.exec(page)?.[1] ?? '']: codeOf(params.message),
    };
    const submitted = await handler(
      new Request(`${ORIGIN}/oauth/connect`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form).toString(),
      }),
    );
    expect(await submitted.text()).toContain('is now connected');

    const connected = await call('run_workflow', { script: DRAFT_THEN_BALANCE });
    expect(connected.structuredContent).toMatchObject({ success: true, value: { balance: 1250 } });
    expect(sent).toEqual(['POST /v1/drafts', 'POST /v1/drafts', 'GET /v1/balance Bearer olivia-billing-token']);
  });
});
