/** The README: every request goes to `baseUrl`, and the `servers` of the document are not used, at any level. */
import 'reflect-metadata';

import type { OAS31 } from 'openapi-spec';

import { App, FrontMcpInstance, LogLevel } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';

const responses = { '200': { description: 'ok' } };

const spec = {
  openapi: '3.1.0',
  info: { title: 'Desk', version: '1.0.0' },
  servers: [{ url: 'https://document.example.com' }],
  paths: {
    '/a': { get: { operationId: 'ofTheDocument', responses } },
    '/b': { servers: [{ url: 'https://path.example.com' }], get: { operationId: 'ofThePath', responses } },
    '/c': { get: { operationId: 'ofTheOperation', servers: [{ url: 'https://op.example.com' }], responses } },
  },
} as unknown as OAS31.OpenAPIObject;

afterEach(() => jest.restoreAllMocks());

it.each([
  ['ofTheDocument', 'https://api.example.com/v1/a'],
  ['ofThePath', 'https://api.example.com/v1/b'],
  ['ofTheOperation', 'https://api.example.com/v1/c'],
])('sends %s to baseUrl', async (name, url) => {
  expect(await calledUrls(name, 'https://api.example.com/v1')).toEqual([url]);
});

it('adds the path to the query of a baseUrl that is a proxy', async () => {
  const baseUrl = 'https://proxy.example.com/?key=k&url=https://api.example.com/v1';

  expect(await calledUrls('ofThePath', baseUrl)).toEqual([`${baseUrl}/b`]);
});

it.each([
  ['a space', 'https://api.example.com/v1 ', 'https://api.example.com/v1/a'],
  ['a line break', '\nhttps://api.example.com/v1/\r\n', 'https://api.example.com/v1/a'],
])('leaves out %s around baseUrl', async (_case, baseUrl, url) => {
  expect(await calledUrls('ofTheDocument', baseUrl)).toEqual([url]);
});

it.each([
  [
    'a fragment',
    'https://api.example.com/#v1',
    "cannot have a fragment ('#'): a request never sends what stands behind it",
  ],
  ['no host', 'https://', 'has to be an http:// or https:// URL with a host'],
  ['no scheme', 'api.example.com/v1', 'has to be an http:// or https:// URL with a host'],
  ['spaces alone', '  ', 'has to be an http:// or https:// URL with a host'],
  [
    'a control character after its host',
    'https://api.example.com\u0001',
    'has to be an http:// or https:// URL with a host',
  ],
])('fails at startup for a baseUrl with %s, without the URL in the message', async (_case, baseUrl, problem) => {
  await expect(calledUrls('ofTheDocument', baseUrl)).rejects.toThrow(
    `[OpenAPI Adapter: servers-ofTheDocument] baseUrl ${problem}.`,
  );
});

it('uses the server of the document without a space around it when baseUrl is empty', async () => {
  const servers = [{ url: ' https://document.example.com/v1 ' }];

  expect(await calledUrls('ofTheDocument', '', { ...spec, servers })).toEqual(['https://document.example.com/v1/a']);
});

/** The URLs that are fetched for a call of the tool. */
async function calledUrls(name: string, baseUrl: string, document = spec): Promise<string[]> {
  const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));

  @App({
    id: 'desk',
    name: 'Desk',
    adapters: [OpenapiAdapter.init({ name: `servers-${name}`, baseUrl, spec: document })],
  })
  class DeskApp {}

  const server = await FrontMcpInstance.createDirect({
    info: { name: 'openapi-document-servers', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
  });
  try {
    expect((await server.callTool(name, {})).isError).toBeFalsy();
  } finally {
    await server.dispose();
  }

  return fetched.mock.calls.map(([sent]) => String(sent));
}
