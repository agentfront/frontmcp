import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestFetchServer, type TestFetchServer } from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, event } from '../../../common';

const region = z.string().meta({ 'x-mcp-header': 'Region' });
const agentOnly = event({
  name: 'agent.event',
  inputSchema: { region },
  payloadSchema: { id: z.string() },
  availableWhen: { surface: ['agent'] },
});

@App({ id: 'desk', name: 'Desk', events: [agentOnly] })
class DeskApp {}

describe('a 2026-07-28 request whose _meta is null', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'null-meta', version: '1.0.0' },
      apps: [DeskApp],
      transport: { defaultProtocolVersion: '2026-07-28' },
    });
  });

  afterAll(async () => {
    await server.instance.shutdown();
  });

  // Served under this revision by default, a request needs no _meta
  it.each<Record<string, string>>([{}, { 'mcp-name': 'agent.event', 'mcp-param-region': 'eu' }])(
    'is answered, not failed, with the headers %j',
    async (headers) => {
      for (const method of ['events/poll', 'events/stream']) {
        const params = { name: 'agent.event', arguments: null, cursor: null, _meta: null };
        const response = await server.handler(
          new Request('http://localhost/', {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          }),
        );

        const { error } = await response.json();
        expect([method, error.code]).not.toEqual([method, -32603]);
        expect(error.message).not.toMatch(/region/i);
      }
    },
  );
});
