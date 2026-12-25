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
  const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));

  @App({
    id: 'desk',
    name: 'Desk',
    adapters: [OpenapiAdapter.init({ name: `servers-${name}`, baseUrl: 'https://api.example.com/v1', spec })],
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

  expect(fetched.mock.calls.map(([sent]) => String(sent))).toEqual([url]);
});
