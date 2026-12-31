/**
 * The MCP Apps pages of a remote app: what the remote is told of its client (`client.ui`), a page that the remote names in
 * a tool and leaves out of its lists, and the `_meta` of a page.
 */
import 'reflect-metadata';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel, type RemoteClientOptions } from '../../common';
import type { Scope } from '../../scope/scope.instance';

const PAGE_TYPE = 'text/html;profile=mcp-app';
const UI_EXTENSION = 'io.modelcontextprotocol/ui';
const APPS_HOST = { capabilities: { extensions: { [UI_EXTENSION]: { mimeTypes: [PAGE_TYPE] } } } };
const CARD = 'ui://crm/card.html';

type Json = Record<string, unknown>;
interface Capabilities {
  extensions?: Record<string, { mimeTypes?: string[] }>;
}

const realFetch = globalThis.fetch;
const servers: TestFetchServer[] = [];

afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const server of servers.splice(0)) await (server.instance.getScopes()[0] as Scope).dispose();
});

/** A gateway to a CRM that lists its card tool with a page only for a client that declares MCP Apps. */
async function gateway(
  protocolVersion: '2026-07-28' | 'legacy',
  client: RemoteClientOptions | undefined,
  { pageKey = 'ui', listed = {} }: { pageKey?: string; listed?: Json } = {},
) {
  let declared: Capabilities | undefined;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body)) as { id?: number; method: string; params?: Json };
    if (id === undefined) return new Response(null, { status: 202 });
    const meta = params?.['_meta'] as Json | undefined;
    const said = meta?.['io.modelcontextprotocol/clientCapabilities'] ?? params?.['capabilities'];
    declared = (said as Capabilities | undefined) ?? declared;
    const showsPages = declared?.extensions?.[UI_EXTENSION]?.mimeTypes?.includes(PAGE_TYPE) === true;
    const page = pageKey === 'ui' ? { ui: { resourceUri: CARD } } : { [pageKey]: CARD };
    const answers: Record<string, Json> = {
      initialize: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'crm', version: '1' },
      },
      'server/discover': { supportedVersions: ['2026-07-28'], capabilities: { tools: {}, resources: {} } },
      'tools/list': { tools: [{ name: 'card', inputSchema: { type: 'object' }, ...(showsPages && { _meta: page }) }] },
      'resources/list': { resources: [] },
      'resources/templates/list': { resourceTemplates: [] },
      'prompts/list': { prompts: [] },
      'resources/read': { contents: [{ uri: params?.['uri'], mimeType: PAGE_TYPE, text: '<p>Card</p>' }] },
      ...(listed as Record<string, Json>),
    };
    return Response.json({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...answers[method] } });
  }) as typeof fetch;

  const app = App.remote('http://crm.test/mcp', {
    name: 'crm',
    transportOptions: { fallbackToSSE: false, ...(protocolVersion === '2026-07-28' && { protocolVersion }) },
    client,
  });
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [app],
    logging: { level: LogLevel.Off },
  } as never);
  servers.push(server);
  const ask = async (method: string, params: Json = {}) => {
    const { message } = await rpc20260728(server.handler, method, params, APPS_HOST);
    return (message.result ?? message.error) as Json;
  };
  const cardMeta = async () => ((await ask('tools/list'))['tools'] as Array<{ _meta?: Json }>)[0]._meta;
  return { ask, cardMeta, declared: () => declared };
}

describe.each(['2026-07-28', 'legacy'] as const)('a remote app with pages (%s)', (protocolVersion) => {
  it('is told of a client that shows pages with client.ui, and its page is read, listed or not', async () => {
    const { ask, cardMeta, declared } = await gateway(protocolVersion, { ui: true });

    expect(await cardMeta()).toMatchObject({ ui: { resourceUri: CARD } });
    expect(declared()?.extensions?.[UI_EXTENSION]).toEqual({ mimeTypes: [PAGE_TYPE] });
    expect(await ask('resources/read', { uri: CARD })).toMatchObject({ contents: [{ text: '<p>Card</p>' }] });
  });

  it('is told of no such client without it', async () => {
    const { cardMeta, declared } = await gateway(protocolVersion, undefined);

    expect(JSON.stringify((await cardMeta()) ?? {})).not.toContain(CARD);
    expect(declared()?.extensions ?? {}).not.toHaveProperty([UI_EXTENSION]);
  });
});

describe('a page of a remote app', () => {
  it.each(['ui/resourceUri', 'openai/outputTemplate'])('is read when the tool names it as %s', async (pageKey) => {
    const { ask } = await gateway('2026-07-28', { ui: true }, { pageKey });

    expect(await ask('resources/read', { uri: CARD })).toMatchObject({ contents: [{ text: '<p>Card</p>' }] });
  });

  it('keeps the _meta that the remote lists it with, such as the domains it may use', async () => {
    const csp = { connectDomains: ['https://api.crm.test'] };
    const resource = { uri: CARD, name: 'card page', mimeType: PAGE_TYPE, _meta: { ui: { csp } } };
    const template = { uriTemplate: 'crm://{id}', name: 'record', _meta: { team: 'sales' } };
    const { ask } = await gateway(
      '2026-07-28',
      { ui: true },
      {
        listed: {
          'resources/list': { resources: [resource] },
          'resources/templates/list': { resourceTemplates: [template] },
        },
      },
    );

    expect((await ask('resources/list'))['resources']).toEqual([
      expect.objectContaining({ uri: CARD, _meta: { ui: { csp, resourceUri: CARD } } }),
    ]);
    expect((await ask('resources/templates/list'))['resourceTemplates']).toEqual([
      expect.objectContaining({ uriTemplate: 'crm://{id}', _meta: { team: 'sales' } }),
    ]);
  });

  it('is not made up for an address that is no ui:// one', async () => {
    const tool = { name: 'card', inputSchema: { type: 'object' }, _meta: { ui: { resourceUri: 'https://crm.test/' } } };
    const { ask } = await gateway('2026-07-28', { ui: true }, { listed: { 'tools/list': { tools: [tool] } } });

    expect((await ask('resources/list'))['resources']).toEqual([]);
  });
});
