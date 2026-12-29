/**
 * What one isolate of a Worker publishes, told on the `events/stream` streams of every isolate, end to end:
 * `createEdgeMcp()` with `notifications`, the hub's class and the real SDK. Each `createEdgeMcp()` here is an isolate.
 */
import 'reflect-metadata';

import { App, event, LogLevel, Tool, ToolContext, z } from '@frontmcp/sdk';

import { FakeNamespace, playWorkerSockets, readMessages } from '../__test-utils__/worker-platform';
import { createEdgeMcp, HubDurableObject, type EdgeMcp } from '../index';

const VERSION = '2026-07-28';
const META = 'io.modelcontextprotocol/';

const InvoicePaid = event({ name: 'invoice.paid', payloadSchema: { invoice: z.string() } });

@Tool({ name: 'pay', inputSchema: { invoices: z.array(z.string()), eventId: z.string().optional() } })
class PayTool extends ToolContext {
  async execute({ invoices, eventId }: { invoices: string[]; eventId?: string }) {
    await Promise.all(invoices.map((invoice) => this.events.publish(InvoicePaid, { invoice }, { eventId })));
    return { paid: invoices.length };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PayTool], events: [InvoicePaid] })
class DeskApp {}

const newIsolate = (maxPerPrincipal = 100): EdgeMcp =>
  createEdgeMcp({
    info: { name: 'edge-events', version: '1.0.0' },
    apps: [DeskApp],
    notifications: {},
    auth: { mode: 'public' },
    events: { webhook: { enabled: false }, subscriptions: { maxPerPrincipal } },
    logging: { level: LogLevel.Off },
  } as never);

let hub: FakeNamespace;
let clients: AbortController;
let takeSocketsAway: () => void;
const environment = { ...process.env };
/** How long a change that contains this text is on its way to the hub. */
let onItsWay: Record<string, number>;

const pause = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  process.env['MCP_SESSION_SECRET'] = 'event-streams-secret-0123456789abcdef';
  takeSocketsAway = playWorkerSockets();
  clients = new AbortController();
  onItsWay = {};
  hub = new FakeNamespace((state) => {
    const object = new HubDurableObject(state);
    const fetch = async (request: Request) => {
      const change = request.method === 'POST' ? await request.clone().text() : '';
      await pause(Object.entries(onItsWay).find(([text]) => change.includes(text))?.[1] ?? 0);
      return object.fetch(request);
    };
    return { fetch };
  });
});

afterEach(async () => {
  clients.abort();
  await pause();
  takeSocketsAway();
  process.env = { ...environment };
});

function send(isolate: EdgeMcp, method: string, params: Record<string, unknown>, address = '198.51.100.1') {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': VERSION,
    'mcp-method': method,
    'mcp-name': String(params['name']),
    'cf-connecting-ip': address,
  };
  const _meta = {
    [`${META}protocolVersion`]: VERSION,
    [`${META}clientInfo`]: { name: 'spec', version: '1' },
    [`${META}clientCapabilities`]: {},
  };
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta } });
  const request = new Request('https://worker.example/', { method: 'POST', headers, body });
  return isolate.fetch(request, { FRONTMCP_HUB: hub });
}

interface Told {
  method: string;
  params: { cursor?: string; truncated?: boolean; data?: { invoice: string } };
}

/** An open stream, and what it was told. */
async function follow(isolate: EdgeMcp, { cursor, address }: { cursor?: string; address?: string } = {}) {
  const told: Told[] = [];
  const response = await send(isolate, 'events/stream', { name: 'invoice.paid', cursor }, address);
  const isOpen = response.headers.get('content-type')?.includes('event-stream') === true;
  if (isOpen) readMessages(response.body as never, (message) => told.push(message as Told), clients.signal);
  await pause();
  const named = (name: string) => told.filter(({ method }) => method.endsWith(`/${name}`)).map(({ params }) => params);
  return {
    isOpen,
    invoices: () => named('event').map(({ data }) => data?.invoice),
    gaps: () => named('active').map(({ truncated }) => truncated),
    lastCursor: () => named('event').at(-1)?.cursor,
  };
}

async function pay(isolate: EdgeMcp, invoices: string[], eventId?: string): Promise<void> {
  const answer = await send(isolate, 'tools/call', { name: 'pay', arguments: { invoices, eventId } });
  expect(await answer.text()).toContain(`"paid":${invoices.length}`);
}

it('events that overtake each other on their way to the hub reach every stream, in the order of the hub', async () => {
  const [here, there] = [newIsolate(), newIsolate()];
  const streams = [await follow(here), await follow(there)];
  onItsWay = { slowest: 300, slower: 150 };

  await Promise.all([
    pay(here, ['slowest']),
    pause(20).then(() => pay(here, ['slower'])),
    pause(40).then(() => pay(there, ['from elsewhere'])),
  ]);
  await pause();

  for (const { invoices } of streams) expect(invoices()).toEqual(['from elsewhere', 'slower', 'slowest']);
});

it('events with the same id that the server chose are events of their own', async () => {
  const [here, there] = [newIsolate(), newIsolate()];
  const streams = [await follow(here), await follow(there)];

  await pay(here, ['draft', 'final'], 'evt_7');
  await pay(here, ['corrected'], 'evt_7');
  await pause();

  for (const { invoices } of streams) expect(invoices()).toEqual(['draft', 'final', 'corrected']);
});

it('a client that comes back is told of a gap, also by the isolate it had left', async () => {
  const [here, there] = [newIsolate(), newIsolate()];
  const left = await follow(here);
  await pay(here, ['first']);
  await pause();
  clients.abort();
  clients = new AbortController();
  await pause();
  await pay(there, ['missed']);

  const back = await follow(here, { cursor: left.lastCursor() });
  await pay(there, ['next']);
  await pause();

  expect(left.gaps()).toEqual([false]);
  expect(back.gaps()).toEqual([true]);
  expect(back.invoices()).toEqual(['next']);
});

it('a stream that was cut off from the hub says so once it is connected again', async () => {
  const [here, there] = [newIsolate(), newIsolate()];
  const stream = await follow(here);

  hub.evict();
  await pay(there, ['missed']);
  await pause(1_200);
  await pay(there, ['next']);
  await pause();

  expect(stream.gaps()).toEqual([false, true]);
  expect(stream.invoices()).toEqual(['next']);
});

it('counts the streams of callers that nobody signed in by their address, over all isolates', async () => {
  const onNode = Object.getOwnPropertyDescriptor(globalThis, 'navigator') as PropertyDescriptor;
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Cloudflare-Workers' }, configurable: true });
  try {
    const [here, there] = [newIsolate(1), newIsolate(1)];
    const address = '198.51.100.7';

    expect((await follow(here, { address })).isOpen).toBe(true);
    expect((await follow(there, { address })).isOpen).toBe(false);
    expect((await follow(there, { address: '198.51.100.8' })).isOpen).toBe(true);
  } finally {
    Object.defineProperty(globalThis, 'navigator', onNode);
  }
});
