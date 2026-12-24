/**
 * An action's body reaches the API in the media type of its operation, over each way a request goes out: to the
 * addresses the outbound check approved, through an egress proxy, and with an injected `fetch`. The host is a `.test`
 * name, which no resolver answers.
 */
import * as dns from 'node:dns';
import { createServer, type Server } from 'node:http';
import * as net from 'node:net';

import { MemoryCredentialResolver } from '../executor/credential-resolver';
import { executeOperation, type OpenApiRuntimeDeps } from '../executor/openapi-runtime';
import type { HiddenOpEntry } from '../registry/hidden-op.registry';
import type { OutboundOptions } from '../skilled-openapi.types';

interface ReceivedRequest {
  method?: string;
  contentType?: string;
  contentLength?: string;
  body: Buffer;
}

let api: Server;
let proxy: Server;
let apiPort: number;
let proxyUrl: string;
let received: ReceivedRequest[];
let tunnels: string[];

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as net.AddressInfo).port;
}

function close(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

beforeAll(async () => {
  api = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { 'content-type': contentType, 'content-length': contentLength } = request.headers;
      received.push({ method: request.method, contentType, contentLength, body: Buffer.concat(chunks) });
      // Without a connection to use again, each request asks the proxy for a tunnel
      response.setHeader('connection', 'close');
      response.setHeader('content-type', 'application/json');
      response.end('{"ok":true}');
    });
  });
  proxy = createServer();
  proxy.on('connect', (request, clientSocket: net.Socket, head: Buffer) => {
    tunnels.push(request.url ?? '');
    const upstream = net.connect(apiPort, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  apiPort = await listen(api);
  proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
});

afterAll(async () => {
  await close(proxy);
  await close(api);
});

beforeEach(() => {
  received = [];
  tunnels = [];
  jest.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
});

afterEach(() => {
  jest.restoreAllMocks();
});

function entryFor(op: Partial<HiddenOpEntry['op']>): HiddenOpEntry {
  return {
    skillId: 'billing',
    bundleId: 'test:bundle',
    bundleVersion: 'v1',
    service: { id: 'svc', baseUrl: `http://api.billing.test:${apiPort}` },
    authBinding: { kind: 'none' },
    op: {
      operationId: 'saveInvoice',
      serviceId: 'svc',
      httpMethod: 'POST',
      pathTemplate: '/v1/invoices',
      inputSchema: { type: 'object', properties: { note: {}, lines: {} } },
      outputSchema: { type: 'object' },
      mapper: [],
      authBindingRef: 'def',
      ...op,
    },
  };
}

function depsWith(outbound: Partial<OutboundOptions>, fetchImpl?: typeof fetch): OpenApiRuntimeDeps {
  return {
    outbound: {
      allowPrivateNetworks: true,
      allowHttp: true,
      maxConcurrencyPerHost: 10,
      defaultTimeoutMs: 5_000,
      defaultMaxResponseBytes: 256 * 1024,
      errorBodies: 'include',
      ...outbound,
    },
    resolver: new MemoryCredentialResolver({}),
    allowedHosts: new Set(['api.billing.test']),
    logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() } as never,
    fetchImpl,
  };
}

const fieldsIn = (contentType: string, encoding?: Record<string, { contentType: string }>) =>
  ['note', 'lines'].map((key) => ({
    inputKey: key,
    type: 'body' as const,
    key,
    serialization: { contentType, ...(encoding ? { encoding } : {}) },
  }));
const wholeIn = (contentType: string, more: object = {}) => [
  { inputKey: 'note', type: 'body' as const, key: 'body', wholeBody: true, serialization: { contentType, ...more } },
];

const INPUT = { note: 'a b&é', lines: ['x', 'y'] };
const BODIES: [string, HiddenOpEntry['op']['mapper'], string | RegExp, unknown][] = [
  ['JSON', fieldsIn('application/json'), 'application/json', '{"note":"a b&é","lines":["x","y"]}'],
  ['JSON for a range', fieldsIn('*/*'), 'application/json', '{"note":"a b&é","lines":["x","y"]}'],
  [
    'a form',
    fieldsIn('application/x-www-form-urlencoded'),
    'application/x-www-form-urlencoded',
    'note=a+b%26%C3%A9&lines=x&lines=y',
  ],
  ['text', wholeIn('text/plain'), 'text/plain', 'a b&é'],
  ['a binary body', wholeIn('application/octet-stream', { binary: true }), 'application/octet-stream', 'a b&é'],
  [
    'multipart/form-data',
    fieldsIn('multipart/form-data'),
    /^multipart\/form-data; boundary=/,
    [
      ['note', 'a b&é'],
      ['lines', 'x'],
      ['lines', 'y'],
    ],
  ],
  [
    'multipart/form-data with typed parts',
    fieldsIn('multipart/form-data', { lines: { contentType: 'text/plain' } }),
    /^multipart\/form-data; boundary=/,
    [
      ['note', 'a b&é'],
      ['lines', 'x'],
      ['lines', 'y'],
    ],
  ],
];

/** The body as the API reads it: its text, or the fields of a form with a boundary. */
async function readBody({ contentType = '', body }: ReceivedRequest): Promise<unknown> {
  if (!contentType.startsWith('multipart/')) return body.toString();
  const form = await new Response(new Uint8Array(body), { headers: { 'content-type': contentType } }).formData();
  return [...form.entries()];
}

describe.each<[string, () => [Partial<OutboundOptions>, typeof fetch?], number]>([
  ['to the approved address', () => [{}], 0],
  ['through an egress proxy', () => [{ egressProxy: proxyUrl }], 1],
  [
    'with an injected fetch',
    () => [{}, (url, init) => fetch(String(url).replace('api.billing.test', '127.0.0.1'), init)],
    0,
  ],
])('%s', (_way, sentBy, tunnelCount) => {
  it.each(BODIES)('sends %s', async (_case, mapper, contentType, expected) => {
    const result = await executeOperation({
      entry: entryFor({ mapper }),
      bundleId: 'acme',
      input: INPUT,
      deps: depsWith(...sentBy()),
    });

    expect(result).toMatchObject({ ok: true, status: 200, data: { ok: true } });
    expect(tunnels).toHaveLength(tunnelCount);
    const [sent] = received;
    expect(sent.method).toBe('POST');
    expect(sent.contentType).toEqual(
      typeof contentType === 'string' ? contentType : expect.stringMatching(contentType),
    );
    expect(sent.contentLength).toBe(String(sent.body.length));
    expect(await readBody(sent)).toEqual(expected);
  });
});

it('sends a GET without the body its operation requires when the input gives none of it', async () => {
  const mapper = fieldsIn('application/json').map((entry) => ({
    ...entry,
    serialization: { ...entry.serialization, requiredBody: true },
  }));
  const entry = entryFor({ httpMethod: 'GET', mapper });

  expect(await executeOperation({ entry, bundleId: 'acme', input: {}, deps: depsWith({}) })).toMatchObject({
    ok: true,
  });
  expect(received).toEqual([expect.objectContaining({ method: 'GET', contentType: undefined, body: Buffer.alloc(0) })]);
});

it('sends lists and objects of the other parameters by their style', async () => {
  const entry = entryFor({
    httpMethod: 'GET',
    pathTemplate: '/v1/invoices/{ids}',
    mapper: [
      { inputKey: 'lines', type: 'path', key: 'ids', required: true },
      { inputKey: 'note', type: 'query', key: 'filter', style: 'deepObject', explode: true },
    ],
  });
  const urls: string[] = [];
  const fetchImpl = async (url: unknown) => {
    urls.push(String(url));
    return new Response('{}', { headers: { 'content-type': 'application/json' } });
  };

  await executeOperation({
    entry,
    bundleId: 'acme',
    input: { lines: ['x', 'y'], note: { state: 'open now' } },
    deps: depsWith({}, fetchImpl as typeof fetch),
  });

  expect(urls).toEqual([`http://api.billing.test:${apiPort}/v1/invoices/x,y?filter%5Bstate%5D=open%20now`]);
});
