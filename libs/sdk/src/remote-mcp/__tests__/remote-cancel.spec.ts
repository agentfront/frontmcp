/** A caller of the gateway that cancels a read or a prompt of a remote app ends the request at the remote. */
import 'reflect-metadata';

import { createTestFetchServer, rpc20260728 } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, LogLevel } from '../../common';
import type { Scope } from '../../scope/scope.instance';

type Json = Record<string, unknown>;
const ANSWERS: Record<string, Json> = {
  initialize: {
    protocolVersion: '2025-11-25',
    capabilities: { resources: {}, prompts: {} },
    serverInfo: { name: 'crm', version: '1' },
  },
  'server/discover': { supportedVersions: ['2026-07-28'], capabilities: { resources: {}, prompts: {} } },
  'tools/list': { tools: [] },
  'resources/list': { resources: [{ name: 'notes', uri: 'crm://notes' }] },
  'resources/templates/list': { resourceTemplates: [] },
  'prompts/list': { prompts: [{ name: 'greet' }] },
};

const realFetch = globalThis.fetch;
let scope: Scope | undefined;
afterEach(async () => {
  globalThis.fetch = realFetch;
  await scope?.dispose();
});

describe.each([
  ['resources/read', { uri: 'crm://notes' }],
  ['prompts/get', { name: 'crm.greet' }],
])('a %s that its caller cancels', (method, params) => {
  it.each(['2026-07-28', 'legacy'] as const)(
    'ends at the remote (%s)',
    async (protocolVersion) => {
      const caller = new AbortController();
      let ended: (how: string) => void = () => undefined;
      const endAtRemote = new Promise<string>((resolve) => (ended = resolve));
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        if (init?.method !== 'POST') return new Response(null, { status: 405 });
        const sent = JSON.parse(String(init.body)) as { id?: number; method: string };
        if (sent.method === 'notifications/cancelled') ended('cancelled');
        if (sent.id === undefined) return new Response(null, { status: 202 });
        const result = ANSWERS[sent.method];
        if (result)
          return Response.json({ jsonrpc: '2.0', id: sent.id, result: { resultType: 'complete', ...result } });
        setTimeout(() => caller.abort(), 10);
        return new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => {
            ended('closed');
            reject(init.signal?.reason);
          }),
        );
      }) as typeof fetch;
      const { handler, instance } = await createTestFetchServer({
        info: { name: 'desk', version: '1.0.0' },
        apps: [
          App.remote('http://crm.test/mcp', {
            name: 'crm',
            transportOptions: { fallbackToSSE: false, ...(protocolVersion === '2026-07-28' && { protocolVersion }) },
          }),
        ],
        logging: { level: LogLevel.Off },
      } as never);
      scope = instance.getScopes()[0] as Scope;

      const answer = rpc20260728((request) => handler(new Request(request, { signal: caller.signal })), method, params);
      answer.catch(() => undefined);

      expect(await endAtRemote).toBe(protocolVersion === '2026-07-28' ? 'closed' : 'cancelled');
    },
    10_000,
  );
});
