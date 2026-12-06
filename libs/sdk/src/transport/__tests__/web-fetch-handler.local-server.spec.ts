/**
 * The web-fetch handler as a local server (Deno, Bun, `wrangler dev`): a request whose peer is a loopback address
 * is served under the loopback names only, as the Express host does on a loopback bind, and an MCP POST carries
 * its message as `application/json`.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import type { CallToolResult } from '@frontmcp/protocol';

import { Tool, ToolContext } from '../../common';
import { App } from '../../common/decorators/app.decorator';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { type Scope } from '../../scope/scope.instance';
import { createWebFetchHandler, type FetchHandlerCtx, type WebFetchHandler } from '../web-fetch-handler';

const calls: string[] = [];

const listNotesInput = { topic: z.string().optional() };

@Tool({ name: 'list_notes', description: 'Lists notes', inputSchema: listNotesInput })
class ListNotesTool extends ToolContext {
  async execute(_input: z.infer<z.ZodObject<typeof listNotesInput>>): Promise<CallToolResult> {
    calls.push('list_notes');
    return { content: [{ type: 'text', text: 'none' }] };
  }
}

@App({ id: 'notes', name: 'notes', tools: [ListNotesTool] })
class NotesApp {}

const CALL_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': '2026-07-28',
  'mcp-method': 'tools/call',
  'mcp-name': 'list_notes',
};
const CALL = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: {
    name: 'list_notes',
    arguments: {},
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
      'io.modelcontextprotocol/clientCapabilities': {},
    },
  },
});

const LOOPBACK_PEER: FetchHandlerCtx = { remoteAddr: { hostname: '127.0.0.1' } };

async function build(overrides: Record<string, unknown> = {}): Promise<{
  instance: FrontMcpInstance;
  handler: WebFetchHandler;
}> {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'local-server-test', version: '1.0.0' },
    apps: [NotesApp],
    ...overrides,
  } as never);
  return { instance, handler: createWebFetchHandler(instance.getScopes()[0] as Scope) };
}

function call(url: string, headers: Record<string, string> = {}): Request {
  return new Request(url, { method: 'POST', headers: { ...CALL_HEADERS, ...headers }, body: CALL });
}

describe('web-fetch handler: a loopback peer', () => {
  let instance: FrontMcpInstance;
  let handler: WebFetchHandler;

  beforeAll(async () => {
    ({ instance, handler } = await build());
  });
  afterAll(async () => instance?.shutdown());
  beforeEach(() => (calls.length = 0));

  it.each(['http://localhost:8787/', 'http://127.0.0.1:8787/', 'http://[::1]:8787/'])(
    'is served under the loopback name %s',
    async (url) => {
      const response = await handler(call(url), LOOPBACK_PEER);

      expect(response.status).toBe(200);
      expect(calls).toEqual(['list_notes']);
    },
  );

  it('is answered 403 under any other host name', async () => {
    const response = await handler(call('http://notes.example.com:8787/'), LOOPBACK_PEER);

    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('is answered 403 from a page of another origin', async () => {
    const response = await handler(call('http://localhost:8787/', { origin: 'https://other.example' }), LOOPBACK_PEER);

    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('is served from a page of the server itself', async () => {
    const response = await handler(call('http://localhost:8787/', { origin: 'http://localhost:8787' }), LOOPBACK_PEER);

    expect(response.status).toBe(200);
  });

  it('is served when its Host header names a loopback name at another port, as miniflare sends it', async () => {
    const response = await handler(call('http://localhost/', { host: '127.0.0.1:57016' }), LOOPBACK_PEER);

    expect(response.status).toBe(200);
    expect(calls).toEqual(['list_notes']);
  });

  it('is answered 403 when its Host header names another host', async () => {
    const response = await handler(call('http://localhost:8787/', { host: 'notes.example.com:8787' }), LOOPBACK_PEER);

    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('is served under any name when no peer address is known', async () => {
    const response = await handler(call('http://notes.example.com/'));

    expect(response.status).toBe(200);
  });
});

describe('web-fetch handler: a loopback peer with the cors option', () => {
  it('is served from a page of an origin the cors option admits, and answered 403 from any other', async () => {
    const instance = await FrontMcpInstance.createForGraph({
      info: { name: 'local-server-test', version: '1.0.0' },
      apps: [NotesApp],
      http: { cors: false },
    } as never);
    const handler = createWebFetchHandler(instance.getScopes()[0] as Scope, {
      cors: { origin: 'http://localhost:5173' },
    });
    try {
      const preflight = await handler(
        new Request('http://localhost:8787/', {
          method: 'OPTIONS',
          headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' },
        }),
        LOOPBACK_PEER,
      );
      const allowed = await handler(call('http://localhost:8787/', { origin: 'http://localhost:5173' }), LOOPBACK_PEER);
      const other = await handler(call('http://localhost:8787/', { origin: 'http://localhost:3000' }), LOOPBACK_PEER);

      expect(preflight.status).toBeLessThan(300);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
      expect([allowed.status, other.status]).toEqual([200, 403]);
    } finally {
      await instance.shutdown();
    }
  });
});

describe('web-fetch handler: a loopback peer with configured hosts', () => {
  it('is checked against allowedHosts instead of the loopback names', async () => {
    const { instance, handler } = await build({
      http: { security: { dnsRebindingProtection: { allowedHosts: ['notes.example.com'] } } },
    });
    try {
      expect((await handler(call('http://notes.example.com/'), LOOPBACK_PEER)).status).toBe(200);
      expect((await handler(call('http://localhost:8787/'), LOOPBACK_PEER)).status).toBe(403);
    } finally {
      await instance.shutdown();
    }
  });

  it('is served under any name when dnsRebindingProtection is off', async () => {
    const { instance, handler } = await build({ http: { security: { dnsRebindingProtection: { enabled: false } } } });
    try {
      expect((await handler(call('http://notes.example.com:8787/'), LOOPBACK_PEER)).status).toBe(200);
    } finally {
      await instance.shutdown();
    }
  });

  it('checks the host of the request URL, not only the Host header', async () => {
    const { instance, handler } = await build({
      http: { security: { dnsRebindingProtection: { allowedHosts: ['notes.example.com'] } } },
    });
    try {
      const response = await handler(call('http://other.example.com/', { host: 'notes.example.com' }));

      expect(response.status).toBe(403);
    } finally {
      await instance.shutdown();
    }
  });
});

describe('web-fetch handler: the Content-Type of an MCP POST', () => {
  let instance: FrontMcpInstance;
  let handler: WebFetchHandler;

  beforeAll(async () => {
    ({ instance, handler } = await build());
  });
  afterAll(async () => instance?.shutdown());
  beforeEach(() => (calls.length = 0));

  it.each(['application/json', 'application/json; charset=utf-8', 'Application/JSON'])(
    'serves a call sent as %s',
    async (contentType) => {
      const response = await handler(call('https://notes.example.com/', { 'content-type': contentType }));

      expect(response.status).toBe(200);
      expect(calls).toEqual(['list_notes']);
    },
  );

  it.each(['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x'])(
    'answers 415 to a call sent as %s and runs nothing',
    async (contentType) => {
      const response = await handler(call('https://notes.example.com/', { 'content-type': contentType }));

      expect(response.status).toBe(415);
      expect(await response.json()).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: 'Unsupported Media Type: Content-Type must be application/json',
          data: expect.objectContaining({ code: 'UNSUPPORTED_MEDIA_TYPE', errorId: expect.any(String) }),
        },
      });
      expect(calls).toEqual([]);
    },
  );
});
