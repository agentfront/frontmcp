/**
 * `publicAccess.resources`: an anonymous caller reads, subscribes to, completes and lists only the resources and
 * templates `publicAccess` lists, as it calls only the tools and gets only the prompts it lists, and its reads count
 * against `publicAccess.rateLimit`. Left out, `resources` follows `tools`: every resource with `tools: 'all'`, none
 * when `tools` is a list.
 */
import 'reflect-metadata';

import { createTestFetchServer, type TestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import { isPubliclyListed, publicResourceEntry } from '../../../auth/public-access.utils';
import {
  App,
  Resource,
  ResourceContext,
  ResourceTemplate,
  Tool,
  ToolContext,
  type FrontMcpConfigInput,
} from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

const reads: string[] = [];

@Tool({ name: 'search', inputSchema: {} })
class SearchTool extends ToolContext {
  async execute() {
    return 'found';
  }
}

@Resource({ name: 'readme', uri: 'docs://readme', mimeType: 'text/plain' })
class ReadmeResource extends ResourceContext {
  async execute(uri: string) {
    reads.push('readme');
    return { contents: [{ uri, text: 'readme' }] };
  }
}

@Resource({ name: 'payroll', uri: 'hr://payroll', mimeType: 'text/plain' })
class PayrollResource extends ResourceContext {
  async execute(uri: string) {
    reads.push('payroll');
    return { contents: [{ uri, text: 'payroll' }] };
  }
}

@ResourceTemplate({ name: 'ticket', uriTemplate: 'tickets://{id}', mimeType: 'text/plain' })
class TicketTemplate extends ResourceContext<{ id: string }> {
  async execute(uri: string) {
    reads.push('ticket');
    return { contents: [{ uri, text: 'ticket' }] };
  }
}

@ResourceTemplate({ name: 'product', uriTemplate: 'catalog://{sku}', mimeType: 'text/plain' })
class ProductTemplate extends ResourceContext<{ sku: string }> {
  async execute(uri: string) {
    reads.push('product');
    return { contents: [{ uri, text: 'product' }] };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [SearchTool],
  resources: [ReadmeResource, PayrollResource, TicketTemplate, ProductTemplate],
})
class DeskApp {}

const ORIGIN = 'https://desk.example.com';
const servers: TestFetchServer[] = [];

afterAll(async () => {
  await disposeServers(servers);
});

beforeEach(() => {
  reads.length = 0;
});

async function serverWith(auth: NonNullable<FrontMcpConfigInput['auth']>): Promise<TestFetchServer> {
  const server = await createTestFetchServer({ info: { name: 'desk', version: '1.0.0' }, apps: [DeskApp], auth });
  servers.push(server);
  return server;
}

/** The JSON-RPC message of a response, whether it came as JSON or as one SSE event. */
async function messageOf(
  response: Response,
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const text = await response.text();
  const data = text.trimStart().startsWith('{')
    ? text
    : text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .join('');
  return JSON.parse(data);
}

async function session(server: TestFetchServer) {
  let id = 0;
  let sessionId = '';
  const send = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await server.handler(
      new Request(`${ORIGIN}/`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
      }),
    );
    sessionId ||= response.headers.get('mcp-session-id') ?? '';
    return messageOf(response);
  };
  await send('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'spec', version: '1' },
  });
  return send;
}

const LISTED = { tools: ['search'], prompts: [], resources: ['docs://readme', 'product'] };

describe('publicAccess.resources on a public server', () => {
  it('reads a listed resource and refuses an unlisted one without running it', async () => {
    const send = await session(await serverWith({ mode: 'public', publicAccess: LISTED }));

    const listed = await send('resources/read', { uri: 'docs://readme' });
    const refused = await send('resources/read', { uri: 'hr://payroll' });

    expect(listed.error).toBeUndefined();
    expect(refused.error?.code).toBe(-32003);
    expect(refused.error?.message).toBe('The resource "hr://payroll" is not available to anonymous callers');
    expect(reads).toEqual(['readme']);
  });

  it('matches a template by its name or URI template, for every URI it serves', async () => {
    const send = await session(await serverWith({ mode: 'public', publicAccess: LISTED }));

    const listedTemplate = await send('resources/read', { uri: 'catalog://sku-1' });
    const unlistedTemplate = await send('resources/read', { uri: 'tickets://42' });

    expect(listedTemplate.error).toBeUndefined();
    expect(unlistedTemplate.error?.message).toContain('not available to anonymous callers');
    expect(reads).toEqual(['product']);
  });

  it('lists only the listed resources and templates', async () => {
    const send = await session(await serverWith({ mode: 'public', publicAccess: LISTED }));

    const resources = await send('resources/list');
    const templates = await send('resources/templates/list');

    expect((resources.result?.['resources'] as Array<{ uri: string }>).map(({ uri }) => uri)).toEqual([
      'docs://readme',
    ]);
    expect(
      (templates.result?.['resourceTemplates'] as Array<{ uriTemplate: string }>).map(({ uriTemplate }) => uriTemplate),
    ).toEqual(['catalog://{sku}']);
  });

  it('refuses a completion for an unlisted template', async () => {
    const send = await session(await serverWith({ mode: 'public', publicAccess: LISTED }));

    const refused = await send('completion/complete', {
      ref: { type: 'ref/resource', uri: 'tickets://{id}' },
      argument: { name: 'id', value: '4' },
    });

    expect(refused.error?.message).toContain('not available to anonymous callers');
  });

  it('lets an anonymous caller read no resource when publicAccess lists tools and leaves resources out', async () => {
    const send = await session(await serverWith({ mode: 'public', publicAccess: { tools: ['search'] } }));

    const refused = await send('resources/read', { uri: 'docs://readme' });
    const resources = await send('resources/list');

    expect(refused.error?.message).toContain('not available to anonymous callers');
    expect(resources.result?.['resources']).toEqual([]);
    expect(reads).toEqual([]);
  });

  it('lets an anonymous caller read every resource when tools is all and resources is left out', async () => {
    const send = await session(await serverWith({ mode: 'public', publicAccess: { rateLimit: 100 } }));

    const payroll = await send('resources/read', { uri: 'hr://payroll' });
    const ticket = await send('resources/read', { uri: 'tickets://7' });

    expect(payroll.error).toBeUndefined();
    expect(ticket.error).toBeUndefined();
    expect(reads).toEqual(['payroll', 'ticket']);
  });

  it('counts anonymous reads against rateLimit', async () => {
    const send = await session(await serverWith({ mode: 'public', publicAccess: { rateLimit: 2 } }));

    await send('resources/read', { uri: 'docs://readme' });
    await send('resources/read', { uri: 'docs://readme' });
    const third = await send('resources/read', { uri: 'docs://readme' });

    expect(JSON.stringify(third).toLowerCase()).toContain('rate limit');
    expect(reads).toHaveLength(2);
  });
});

async function scopeWith(publicAccess: Record<string, unknown>) {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: { mode: 'public', publicAccess },
  });
  const scope = instance.getScopes()[0];
  if (!scope) throw new Error('the server config produced no scope');
  return scope;
}

const subscribe = (uri: string) => ({ method: 'resources/subscribe' as const, params: { uri } });
const read = (uri: string) => ({ method: 'resources/read' as const, params: { uri } });

describe('publicAccess.resources and resources/subscribe', () => {
  it('subscribes to a listed resource and refuses a subscription to an unlisted one', async () => {
    const scope = await scopeWith(LISTED);

    await expect(
      scope.runFlowForOutput('resources:subscribe', { request: subscribe('docs://readme'), ctx: { authInfo: {} } }),
    ).resolves.toBeDefined();
    await expect(
      scope.runFlowForOutput('resources:subscribe', { request: subscribe('hr://payroll'), ctx: { authInfo: {} } }),
    ).rejects.toThrow('The resource "hr://payroll" is not available to anonymous callers');
  });

  it('does not count subscriptions against rateLimit', async () => {
    const scope = await scopeWith({ rateLimit: 1 });

    for (let subscription = 0; subscription < 3; subscription++) {
      await scope.runFlowForOutput('resources:subscribe', {
        request: subscribe('docs://readme'),
        ctx: { authInfo: {} },
      });
    }
    const result = await scope.runFlowForOutput('resources:read-resource', {
      request: read('docs://readme'),
      ctx: { authInfo: {} },
    });

    expect(JSON.stringify(result)).toContain('readme');
  });
});

describe('publicAccess.resources and an agent reading its own resources', () => {
  it("does not hold the agent's own read (agentPrivateCall) to the list", async () => {
    const scope = await scopeWith({ tools: ['search'], resources: [] });
    const request = read('hr://payroll');

    const result = await scope.runFlowForOutput('resources:read-resource', {
      request,
      ctx: { authInfo: {}, agentPrivateCall: true },
    });

    expect(JSON.stringify(result)).toContain('payroll');
    await expect(scope.runFlowForOutput('resources:read-resource', { request, ctx: { authInfo: {} } })).rejects.toThrow(
      'not available to anonymous callers',
    );
  });
});

describe('isPubliclyListed for resources', () => {
  const resource = { fullName: 'desk.readme', name: 'readme', uri: 'docs://readme', isTemplate: false };
  const template = { fullName: 'desk.ticket', name: 'ticket', uriTemplate: 'tickets://{id}', isTemplate: true };
  const unshared = () => false;

  it('matches a resource by its full name, name or URI, and a template by its URI template', () => {
    for (const name of ['desk.readme', 'readme', 'docs://readme']) {
      expect(isPubliclyListed({ resources: [name] }, 'resources', publicResourceEntry(resource), unshared)).toBe(true);
    }
    expect(
      isPubliclyListed({ resources: ['tickets://{id}'] }, 'resources', publicResourceEntry(template), unshared),
    ).toBe(true);
    expect(isPubliclyListed({ resources: ['tickets://1'] }, 'resources', publicResourceEntry(template), unshared)).toBe(
      false,
    );
  });

  it('matches a resource by its full name or URI, and not by a name another app shares', () => {
    const shared = (_: string, as: 'name' | 'fullName') => as === 'name';
    for (const name of ['desk.readme', 'docs://readme']) {
      expect(isPubliclyListed({ resources: [name] }, 'resources', publicResourceEntry(resource), shared)).toBe(true);
    }
    expect(isPubliclyListed({ resources: ['readme'] }, 'resources', publicResourceEntry(resource), shared)).toBe(false);
  });

  it('follows tools when resources is left out', () => {
    expect(isPubliclyListed({ tools: 'all' }, 'resources', publicResourceEntry(resource), unshared)).toBe(true);
    expect(isPubliclyListed({ tools: ['search'] }, 'resources', publicResourceEntry(resource), unshared)).toBe(false);
  });
});

@Resource({ name: 'readme', uri: 'wiki://readme', mimeType: 'text/plain' })
class WikiReadmeResource extends ResourceContext {
  async execute(uri: string) {
    reads.push('wiki readme');
    return { contents: [{ uri, text: 'wiki readme' }] };
  }
}

@ResourceTemplate({ name: 'ticket', uriTemplate: 'wiki-tickets://{id}', mimeType: 'text/plain' })
class WikiTicketTemplate extends ResourceContext<{ id: string }> {
  async execute(uri: string) {
    reads.push('wiki ticket');
    return { contents: [{ uri, text: 'wiki ticket' }] };
  }
}

@App({ id: 'wiki', name: 'Wiki', resources: [WikiReadmeResource, WikiTicketTemplate] })
class WikiApp {}

async function twoAppSession(resources: string[]) {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp, WikiApp],
    auth: { mode: 'public', publicAccess: { tools: [], prompts: [], resources } },
  });
  servers.push(server);
  return session(server);
}

const urisOf = (result: Record<string, unknown> | undefined) =>
  ((result?.['resources'] ?? []) as Array<{ uri: string }>).map(({ uri }) => uri).sort();
const templatesOf = (result: Record<string, unknown> | undefined) =>
  ((result?.['resourceTemplates'] ?? []) as Array<{ uriTemplate: string }>)
    .map(({ uriTemplate }) => uriTemplate)
    .sort();

describe('publicAccess.resources listing a name two apps share', () => {
  it("lists and reads neither app's resource or template of that name", async () => {
    const send = await twoAppSession(['readme', 'ticket']);

    const resources = await send('resources/list');
    const templates = await send('resources/templates/list');
    const readResults = await Promise.all(
      ['docs://readme', 'wiki://readme', 'tickets://1', 'wiki-tickets://1'].map((uri) =>
        send('resources/read', { uri }),
      ),
    );
    const completion = await send('completion/complete', {
      ref: { type: 'ref/resource', uri: 'wiki-tickets://{id}' },
      argument: { name: 'id', value: '4' },
    });

    expect(urisOf(resources.result)).toEqual([]);
    expect(templatesOf(templates.result)).toEqual([]);
    for (const refused of [...readResults, completion]) {
      expect(refused.error?.message).toContain('not available to anonymous callers');
    }
    expect(reads).toEqual([]);
  });

  it("lists and reads the one its full name or URI names, and refuses the other app's", async () => {
    const send = await twoAppSession(['desk.readme', 'wiki-tickets://{id}']);

    const resources = await send('resources/list');
    const templates = await send('resources/templates/list');
    const deskReadme = await send('resources/read', { uri: 'docs://readme' });
    const wikiReadme = await send('resources/read', { uri: 'wiki://readme' });
    const wikiTicket = await send('resources/read', { uri: 'wiki-tickets://2' });
    const deskTicket = await send('resources/read', { uri: 'tickets://2' });

    expect(urisOf(resources.result)).toEqual(['docs://readme']);
    expect(templatesOf(templates.result)).toEqual(['wiki-tickets://{id}']);
    expect(deskReadme.error).toBeUndefined();
    expect(wikiTicket.error).toBeUndefined();
    expect(wikiReadme.error?.message).toContain('not available to anonymous callers');
    expect(deskTicket.error?.message).toContain('not available to anonymous callers');
    expect(reads).toEqual(['readme', 'wiki ticket']);
  });

  it('keeps a resource name only one app has', async () => {
    const send = await twoAppSession(['payroll']);

    const payroll = await send('resources/read', { uri: 'hr://payroll' });

    expect(payroll.error).toBeUndefined();
    expect(reads).toEqual(['payroll']);
  });
});
