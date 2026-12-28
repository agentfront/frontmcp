/**
 * A call is refused where the caller's credential for its operation is missing, also when `additionalHeaders` or
 * `staticAuth` fill another scheme of it. The caller's credential comes from `securityResolver`, `authProviderMapper`,
 * `passthroughCallerToken` or the tool input.
 */

import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

import OpenapiAdapter from '../openapi.adapter';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { createMockLogger } from './fixtures';

const securitySchemes = {
  AppKey: { type: 'apiKey', in: 'header', name: 'X-App-Key' },
  UserKey: { type: 'apiKey', in: 'header', name: 'X-User-Key' },
  Session: { type: 'apiKey', in: 'cookie', name: 'sid' },
  Token: { type: 'http', scheme: 'bearer' },
  Password: { type: 'http', scheme: 'basic' },
  Certificate: { type: 'mutualTLS' },
};
type Scheme = keyof typeof securitySchemes;
type Options = Partial<OpenApiAdapterOptions>;
type Call = { token?: string; input?: Record<string, string> };
type ToolFn = () => (input: object, toolCtx: { context: object }) => Promise<unknown>;

const received: Record<string, string>[] = [];
const api = http.createServer((request, response) => {
  const names = ['authorization', 'cookie', 'x-app-key', 'x-user-key', 'x-tenant'];
  received.push(
    Object.fromEntries(names.flatMap((name) => (request.headers[name] ? [[name, `${request.headers[name]}`]] : []))),
  );
  response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
});
beforeAll(() => new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve)));
afterAll(() => new Promise((resolve) => api.close(resolve)));
beforeEach(() => {
  received.length = 0;
});

/** Calls an operation that needs every scheme of one of the alternatives. */
async function call(alternatives: Scheme[][], options: Options, { token, input = {} }: Call = {}) {
  const baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const security = alternatives.map((schemes) => Object.fromEntries(schemes.map((scheme) => [scheme, []])));
  const adapter = new OpenapiAdapter({
    name: 'desk',
    baseUrl,
    logger: createMockLogger(),
    spec: {
      openapi: '3.1.0',
      info: { title: 'Desk API', version: '1.0.0' },
      components: { securitySchemes },
      paths: {
        '/tickets': { get: { operationId: 'listTickets', security, responses: { 200: { description: 'ok' } } } },
      },
    },
    ...options,
  } as unknown as OpenApiAdapterOptions);
  const { tools } = await adapter.fetch();
  const [listTickets] = tools as unknown as ToolFn[];
  await listTickets()(input, { context: { authInfo: { token } } });
}

const appKey: Options = { additionalHeaders: { 'X-App-Key': 'app-1' } };
const passthrough: Options = { passthroughCallerToken: true };
const mapped = (credentials: Partial<Record<Scheme, string>>, ...missing: Scheme[]): Options => ({
  authProviderMapper: Object.fromEntries([
    ...Object.entries(credentials).map(([scheme, value]) => [scheme, () => value]),
    ...missing.map((scheme) => [scheme, () => undefined]),
  ]),
});
const headersMapper = (name: string, value: string): Options => ({
  headersMapper: (_ctx, headers) => (headers.set(name, value), headers),
});

describe('OpenAPI adapter: the credential of the caller is missing', () => {
  it.each<[string, Scheme[][], Options, string, Call?]>([
    ['a caller without a token', [['AppKey', 'Token']], { ...appKey, ...passthrough }, 'Token (http)'],
    [
      'a caller without a token, for each alternative',
      [['AppKey', 'Token'], ['Password']],
      { ...appKey, ...mapped({}, 'Token', 'Password') },
      'Token (http), Password (http)',
    ],
    [
      'a securityResolver without a credential',
      [['AppKey', 'Token']],
      { ...appKey, securityResolver: () => ({}) },
      'Token (http)',
    ],
    [
      'a securityResolver with an undefined token',
      [['AppKey', 'Token'], ['UserKey']],
      { ...appKey, securityResolver: () => ({ jwt: undefined }) },
      'Token (http), UserKey (apiKey)',
    ],
    ['a function without a value', [['AppKey', 'Token']], { ...appKey, ...mapped({}, 'Token') }, 'Token (http)'],
    [
      'a function without a value, beside staticAuth',
      [['AppKey', 'Token']],
      { ...mapped({}, 'Token'), staticAuth: { apiKey: 'app-1' } },
      'Token (http)',
    ],
    [
      'a function without a value, where the token is for another scheme',
      [['AppKey', 'UserKey']],
      { ...appKey, ...passthrough, ...mapped({}, 'UserKey') },
      'UserKey (apiKey)',
      { token: 'token-1' },
    ],
    [
      'a tool input without the key',
      [['AppKey', 'UserKey']],
      { ...appKey, securitySchemesInInput: ['UserKey'] },
      'UserKey (apiKey)',
    ],
    [
      'a tool input with the key that additionalHeaders set',
      [['AppKey', 'Token']],
      { ...appKey, ...passthrough, generateOptions: { includeSecurityInInput: true } },
      'Token (http)',
      { input: { AppKey: 'key-1' } },
    ],
    [
      'a tool input with the key that staticAuth has',
      [['AppKey', 'Token']],
      { ...mapped({}, 'Token'), staticAuth: { apiKey: 'app-1' }, securitySchemesInInput: ['AppKey'] },
      'Token (http)',
      { input: { AppKey: 'key-1' } },
    ],
    [
      'a tool input with a session, where additionalHeaders set the Cookie header',
      [['AppKey', 'Session']],
      { additionalHeaders: { 'X-App-Key': 'app-1', Cookie: 'theme=dark' }, securitySchemesInInput: ['Session'] },
      'Session (apiKey)',
      { input: { Session: 'session-1' } },
    ],
    [
      'a securityResolver with blank values',
      [['AppKey', 'Token']],
      { ...appKey, securityResolver: () => ({ jwt: ' ', apiKeys: { 'X-User-Key': '' } }) },
      'Token (http)',
    ],
    [
      'a securityResolver with a blank cookie',
      [['AppKey', 'Session']],
      { ...appKey, securityResolver: () => ({ cookies: { sid: '' } }) },
      'Session (apiKey)',
    ],
    [
      'a function with a blank value, beside a headersMapper',
      [['AppKey', 'Token']],
      { ...appKey, ...mapped({ Token: ' ' }), ...headersMapper('X-Tenant', 'acme') },
      'Token (http)',
    ],
    [
      'a headersMapper that sets another header',
      [['AppKey', 'Token']],
      { ...appKey, ...passthrough, ...headersMapper('X-Tenant', 'acme') },
      'Token (http)',
    ],
    [
      'a headersMapper that sets a blank token',
      [['AppKey', 'Token']],
      { ...appKey, ...passthrough, ...headersMapper('Authorization', 'Bearer ') },
      'Token (http)',
    ],
    [
      'a cookie in additionalHeaders',
      [['Session', 'Token']],
      { additionalHeaders: { Cookie: 'sid=app-1' }, ...passthrough },
      'Token (http)',
    ],
  ])('refuses the call and names the missing scheme: %s', async (...row) => {
    const [, alternatives, options, missing, details] = row;
    const refused = expect(call(alternatives, options, details)).rejects;

    await refused.toThrow(`no credential for its security schemes.\nRequired security schemes: ${missing}\n`);
    expect(received).toEqual([]);
  });
});

describe('OpenAPI adapter: the credential of the caller is there', () => {
  const both = { 'x-app-key': 'app-1', authorization: 'Bearer token-1' };

  it.each<[string, Scheme[][], Options, Record<string, string>, Call?]>([
    ['the token', [['AppKey', 'Token']], { ...appKey, ...passthrough }, both, { token: 'token-1' }],
    [
      'the token, for one of two alternatives',
      [['AppKey', 'Token'], ['Password']],
      { ...appKey, ...passthrough },
      both,
      { token: 'token-1' },
    ],
    [
      'the token of a securityResolver, for the second alternative',
      [['Password'], ['AppKey', 'Token']],
      { ...appKey, securityResolver: () => ({ jwt: 'token-1' }) },
      both,
    ],
    [
      'the key of a securityResolver',
      [['AppKey', 'UserKey'], ['Password']],
      { ...appKey, securityResolver: () => ({ apiKeys: { 'X-User-Key': 'user-1' } }) },
      { 'x-app-key': 'app-1', 'x-user-key': 'user-1' },
    ],
    [
      'the token beside a cookie in additionalHeaders',
      [['Session', 'Token'], ['Password']],
      { additionalHeaders: { Cookie: 'sid=app-1' }, ...passthrough },
      { cookie: 'sid=app-1', authorization: 'Bearer token-1' },
      { token: 'token-1' },
    ],
    [
      'the key of the tool input',
      [['AppKey', 'UserKey']],
      { ...appKey, securitySchemesInInput: ['UserKey'] },
      { 'x-app-key': 'app-1', 'x-user-key': 'user-1' },
      { input: { UserKey: 'user-1' } },
    ],
    [
      'a token of the headersMapper, in a form of its own',
      [['AppKey', 'Token']],
      { ...appKey, ...passthrough, ...headersMapper('Authorization', 'token token-1') },
      { 'x-app-key': 'app-1', authorization: 'token token-1' },
    ],
    [
      'the token, where the document names one more scheme',
      [['AppKey', 'Token', 'UserKey']],
      { ...appKey, ...passthrough },
      both,
      { token: 'token-1' },
    ],
  ])('sends the call with it: %s', async (...row) => {
    const [, alternatives, options, sent, details] = row;
    await call(alternatives, options, details);

    expect(received).toEqual([sent]);
  });
});

describe('OpenAPI adapter: a customResolver', () => {
  it('is asked once in a call for each scheme', async () => {
    const customResolver = jest.fn(async ({ scheme }: { scheme: string }) =>
      scheme === 'Token' ? 'Bearer token-1' : undefined,
    );
    await call([['AppKey', 'Token'], ['Password']], { ...appKey, securityResolver: () => ({ customResolver }) });

    expect(received).toEqual([{ 'x-app-key': 'app-1', authorization: 'Bearer token-1' }]);
    expect(customResolver.mock.calls.map(([{ scheme }]) => scheme).sort()).toEqual(['AppKey', 'Password', 'Token']);
  });
});

describe('OpenAPI adapter: an operation that takes a call without a credential of the caller', () => {
  const withoutToken: Options = {
    loadOptions: {
      overlays: {
        overlay: '1.0.0',
        info: { title: 'Operations without a token', version: '1.0.0' },
        actions: [{ target: "$.paths['/tickets'].get.security[0].Token", remove: true }],
      },
    },
  };

  it.each<[string, Scheme[][], Options]>([
    ['the app key is one alternative', [['AppKey', 'Token'], ['AppKey']], {}],
    ['the credential is optional', [['AppKey', 'Token'], []], {}],
    ['a client certificate is one alternative', [['Certificate'], ['AppKey', 'Token']], {}],
    ['an overlay takes the token out', [['AppKey', 'Token']], withoutToken],
  ])('is called where %s', async (_case, alternatives, options) => {
    await call(alternatives, { ...appKey, ...passthrough, ...options });

    expect(received).toEqual([{ 'x-app-key': 'app-1' }]);
  });
});
