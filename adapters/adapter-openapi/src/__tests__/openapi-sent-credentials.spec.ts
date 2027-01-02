/** An answer has `[REDACTED]` where the API repeats a credential the server added to the request. */

import type { McpOpenAPITool, ResolvedSecurity } from 'mcp-from-openapi';

import { serverCredentialTexts } from '../openapi.sent-credentials';
import { createOpenApiTool } from '../openapi.tool';

const KEY = 'example-server-key';
const PAIR = 'service:example-password';
const ENCODED_PAIR = Buffer.from(PAIR).toString('base64');

const scheme = (type: string, key: string) => ({
  inputKey: 'auth',
  key,
  type,
  required: true,
  security: { scheme: 'auth', type: 'apiKey' },
});
const toolWith = (...mapper: object[]) => ({ name: 'getItem', mapper }) as unknown as McpOpenAPITool;

function textsOf({
  tool = toolWith(),
  credentials = {},
  before = {},
  headers = {},
  input = {},
  isFromInput = false,
}: {
  tool?: McpOpenAPITool;
  credentials?: Partial<ResolvedSecurity>;
  before?: Record<string, string>;
  headers?: Record<string, string>;
  input?: unknown;
  isFromInput?: boolean;
}): string[] {
  return serverCredentialTexts(tool, {
    credentials: { headers: {}, query: {}, cookies: {}, ...credentials } as ResolvedSecurity,
    before: new Headers(before),
    headers: new Headers(headers),
    input,
    isFromInput: () => isFromInput,
  });
}

describe('serverCredentialTexts', () => {
  it('names what the security schemes of the operation got, in each place', () => {
    const credentials = {
      headers: { 'X-Acme': 'header-credential' },
      query: { k: 'query-credential' },
      cookies: { sid: 'cookie-credential' },
    };
    expect(textsOf({ tool: toolWith(scheme('header', 'X-Acme')), credentials })).toEqual([
      'query-credential',
      'cookie-credential',
      'header-credential',
    ]);
  });

  it('names the credentials additionalHeaders and headersMapper set, and no other header', () => {
    const headers = { 'x-api-key': KEY, 'x-region': 'us-east-1', accept: 'application/json' };
    expect(textsOf({ headers })).toEqual([KEY]);
  });

  it('leaves a header the arguments of the call set', () => {
    const headers = { 'x-session-token': 'token-of-the-call' };
    expect(textsOf({ before: headers, headers })).toEqual([]);
  });

  it('names a credential without its scheme, and the pair and password of a Basic one', () => {
    expect(textsOf({ headers: { authorization: `Bearer ${KEY}` } })).toEqual([`Bearer ${KEY}`, KEY]);
    expect(textsOf({ headers: { authorization: `Basic ${ENCODED_PAIR}` } })).toEqual([
      `Basic ${ENCODED_PAIR}`,
      ENCODED_PAIR,
      PAIR,
      'example-password',
    ]);
    expect(textsOf({ headers: { authorization: 'Basic not*base64' } })).toContain('not*base64');
  });

  it('names the values of a Cookie header', () => {
    expect(textsOf({ headers: { cookie: 'lang=en; sid=cookie-credential' } })).toEqual(['en', 'cookie-credential']);
  });

  it('leaves out a credential the arguments of the call carry', () => {
    const tool = toolWith(scheme('header', 'Authorization'));
    const credentials = { headers: { Authorization: 'Bearer token-of-the-caller' } };
    const input = { auth: 'token-of-the-caller' };
    expect(textsOf({ tool, credentials, input, isFromInput: true })).toEqual([]);
    expect(textsOf({ tool, credentials, input })).toHaveLength(2);
    expect(textsOf({ tool, credentials, input: undefined, isFromInput: true })).toHaveLength(2);
  });
});

describe('the answer of a tool', () => {
  const log = () => undefined;
  const logger = { verbose: log, debug: log, info: log, warn: log, error: log, child: () => logger };
  const operation = {
    name: 'getItem',
    description: 'Get an item',
    inputSchema: { type: 'object', properties: {} },
    mapper: [],
    metadata: { path: '/item', method: 'get' },
  } as unknown as McpOpenAPITool;

  async function answerTo(status: number, body: unknown, options: object = {}): Promise<unknown> {
    const fetched = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
      );
    const settings = { name: 'items', baseUrl: 'http://localhost/v1', additionalHeaders: { 'x-api-key': KEY } };
    const run = createOpenApiTool(operation, { ...settings, ...options } as never, logger as never)();
    try {
      return await (run as unknown as (input: object, context: object) => Promise<unknown>)({}, { context: {} });
    } finally {
      fetched.mockRestore();
    }
  }

  it('has [REDACTED] in its data', async () => {
    await expect(answerTo(200, { id: 7, headers: { 'x-api-key': KEY } })).resolves.toEqual({
      status: 200,
      ok: true,
      data: { id: 7, headers: { 'x-api-key': '[REDACTED]' } },
    });
  });

  it('has [REDACTED] in the error and the body of a failure', async () => {
    const answer = (await answerTo(401, { message: `no such key: ${KEY}` })) as { content: [{ text: string }] };
    expect(JSON.parse(answer.content[0].text)).toEqual({
      status: 401,
      error: 'no such key: [REDACTED]',
      data: { message: 'no such key: [REDACTED]' },
    });
  });
});
