/**
 * The README: every request goes to `baseUrl`, and the `servers` of the document are not used, at any level. With an empty
 * `baseUrl` they are, for requests without a credential or to the origin of the document's own URL.
 */
import 'reflect-metadata';

import { promises as dns } from 'node:dns';
import type { RequestOptions } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { McpOpenAPITool } from 'mcp-from-openapi';
import type { OAS31 } from 'openapi-spec';

import { App, FrontMcpInstance, LogLevel, type FrontMcpLogger } from '@frontmcp/sdk';

import OpenapiAdapter from '../openapi.adapter';
import { fetchOfServer } from '../openapi.document-servers';
import { serverUrlOf } from '../openapi.request-url';
import { createOpenApiTool } from '../openapi.tool';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { toolOf } from './operation.fixture';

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

/** A server whose address is not looked up; every request of these tests is answered here. */
const PUBLIC_SERVER = 'https://203.0.112.9';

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
  const servers = [{ url: ` ${PUBLIC_SERVER}/v1 ` }];

  expect(await calledUrls('ofTheDocument', '', { ...spec, servers })).toEqual([`${PUBLIC_SERVER}/v1/a`]);
});

describe('with an empty baseUrl', () => {
  const adapterOf = (more: Partial<OpenApiAdapterOptions>) =>
    new OpenapiAdapter({ name: 'desk', baseUrl: '', spec, ...more } as OpenApiAdapterOptions);

  it.each<[string, Partial<OpenApiAdapterOptions>]>([
    ['staticAuth', { staticAuth: { jwt: 'token' } }],
    ['additionalHeaders', { additionalHeaders: { 'x-tenant': 'desk' } }],
    ['credentials in the tool input', { securitySchemesInInput: ['key'] }],
    ['inputTransforms', { inputTransforms: { perTool: { ofTheDocument: [{ inputKey: 'a', inject: () => 'b' }] } } }],
  ])('asks for a baseUrl at startup for an adapter with %s', async (option, more) => {
    await expect(adapterOf(more).fetch()).rejects.toThrow(
      '[OpenAPI Adapter: desk] baseUrl is empty, so the calls go to the servers of the document ' +
        '(https://document.example.com, https://path.example.com, https://op.example.com). ' +
        `With ${option}, they go only to the origin of the document's own URL: set baseUrl to the address of the API.`,
    );
  });

  it('starts with options that add nothing', async () => {
    const { tools } = await adapterOf({
      additionalHeaders: {},
      passthroughCallerToken: false,
      inputTransforms: { global: [], perTool: { ofTheDocument: [] } },
    }).fetch();

    expect(tools).toHaveLength(3);
  });

  it.each<[string, Partial<OpenApiAdapterOptions>]>([
    ['by default', {}],
    [
      'where documents may be read from such an address',
      { loadOptions: { refResolution: { allowedProtocols: ['https'], allowInternalIPs: true } } },
    ],
  ])('asks for a baseUrl for a server inside the network, %s', async (_when, more) => {
    jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '10.0.0.5', family: 4 }] as never);
    const options = { name: 'desk', baseUrl: '', spec, ...more } as OpenApiAdapterOptions;

    await expect(fetchOfServer('https://desk.example.com/a', options)).rejects.toThrow(
      'the servers of a document have to be at public ones: name the API in baseUrl',
    );
    await expect(calledUrls('ofTheDocument', '', spec, more)).rejects.toThrow();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('calls a public server whatever hosts a $ref may be read from, but none in blockedHosts', async () => {
    const document = { ...spec, servers: [{ url: PUBLIC_SERVER }] };
    const withHosts = (hosts: object) => ({ loadOptions: { refResolution: hosts } });

    const allowed = withHosts({ allowedProtocols: ['https'], allowedHosts: ['schemas.example.com'] });
    expect(await calledUrls('ofTheDocument', '', document, allowed)).toEqual([`${PUBLIC_SERVER}/a`]);
    await expect(
      calledUrls('ofTheDocument', '', document, withHosts({ blockedHosts: ['203.0.112.9'] })),
    ).rejects.toThrow();
  });

  it('ends a call at requestTimeoutMs while the name of the server is looked up', async () => {
    jest.spyOn(dns, 'lookup').mockReturnValue(new Promise(() => undefined) as never);
    const logger = { error: jest.fn(), warn: jest.fn() } as unknown as FrontMcpLogger;
    const options = { name: 'desk', baseUrl: '', spec, requestTimeoutMs: 20 } as OpenApiAdapterOptions;
    const run = createOpenApiTool(await toolOf({}), options, logger)() as unknown as (
      input: object,
      toolContext: object,
    ) => Promise<unknown>;
    const call = run({}, { context: {} }).catch((error: Error) => error.message);
    const waiting = new Promise((resolve) => setTimeout(resolve, 1_000, 'still waiting').unref());

    expect(await Promise.race([call, waiting])).toBe("Request timeout after 20ms for tool 'op'");
  });

  it('ends a call at requestTimeoutMs while the body of the answer arrives', async () => {
    const http = jest.requireActual<typeof import('node:http')>('node:http');
    const host = http.createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' }).write('{"items":');
    });
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
    const { port } = host.address() as AddressInfo;
    const request = http.request;
    // The connection to the public server comes to the host of this test
    jest
      .spyOn(http, 'request')
      .mockImplementation(((_url: URL, sent: RequestOptions, answer: () => void) =>
        request({ ...sent, host: '127.0.0.1', port, lookup: undefined }, answer)) as never);
    try {
      const logger = { error: jest.fn(), warn: jest.fn() } as unknown as FrontMcpLogger;
      const servers = [{ url: 'http://desk.example.com' }];
      jest.spyOn(dns, 'lookup').mockResolvedValue([{ address: '203.0.112.9', family: 4 }] as never);
      const operation = await toolOf({});
      const tool = { ...operation, metadata: { ...operation.metadata, servers } };
      const options = { name: 'desk', baseUrl: '', spec, requestTimeoutMs: 200 } as OpenApiAdapterOptions;
      const run = createOpenApiTool(tool, options, logger)() as unknown as (a: object, b: object) => Promise<unknown>;

      await expect(run({}, { context: {} })).rejects.toThrow("Request timeout after 200ms for tool 'op'");
    } finally {
      host.closeAllConnections();
      await new Promise((resolve) => host.close(resolve));
    }
  });

  it('is not needed for an API inside the network: baseUrl names it', async () => {
    expect(await calledUrls('ofTheDocument', 'http://10.0.0.5:8080')).toEqual(['http://10.0.0.5:8080/a']);
  });
});

describe('the variables of a server URL', () => {
  let tool: McpOpenAPITool;
  beforeAll(async () => {
    tool = await toolOf({});
  });
  const urlOf = (url: string, variables: Record<string, { default: string }>) => {
    return serverUrlOf({ ...tool, metadata: { ...tool.metadata, servers: [{ url, variables }] } }, '');
  };

  it('have their defaults, each of which is a text', () => {
    const variables = { region: { default: 'eu' }, version: { default: 'v1' } };

    expect(urlOf('https://{region}.example.com/{version}/{region}/', variables)).toBe('https://eu.example.com/v1/eu');
    expect(() => urlOf('https://example.com/{path}', { path: { default: '{version}' }, ...variables })).toThrow(
      "has a variable '{version}' without a default",
    );
  });

  it('can make the URL 65,536 characters long', () => {
    const origin = 'https://example.com/';
    const urlWith = (length: number) =>
      urlOf(`${origin}{path}`, { path: { default: 'p'.repeat(length - origin.length) } });

    expect(urlWith(65_536)).toHaveLength(65_536);
    expect(() => urlWith(65_537)).toThrow(/longer than 65536 characters/);
    // Also where one default alone is longer, so that it is not filled in
    expect(() => urlWith(100_000)).toThrow(/longer than 65536 characters/);
  });
});

/** The URLs that are fetched for a call of the tool. */
async function calledUrls(
  name: string,
  baseUrl: string,
  document = spec,
  more: Partial<OpenApiAdapterOptions> = {},
): Promise<string[]> {
  const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));

  @App({
    id: 'desk',
    name: 'Desk',
    adapters: [
      OpenapiAdapter.init({ name: `servers-${name}`, baseUrl, spec: document, ...more } as OpenApiAdapterOptions),
    ],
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
