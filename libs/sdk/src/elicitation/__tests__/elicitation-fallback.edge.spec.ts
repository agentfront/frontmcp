/**
 * A client without elicitation on an edge runtime without sessions: each of its requests may reach another isolate, so
 * its question needs a store they share. Without one the call says what to configure; with D1, the answer sent through
 * `sendElicitationResult` completes the call at another isolate, once.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestD1Database } from '../../__test-utils__/helpers/cloudflare-stores.helpers';
import {
  createTestFetchServer,
  createTestJwtIssuer,
  type JsonRpcMessage,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';

const deployed: string[] = [];

@Tool({ name: 'deploy', inputSchema: { version: z.string() } })
class DeployTool extends ToolContext {
  async execute({ version }: { version: string }) {
    const answer = await this.elicit(`Deploy ${version}?`, z.object({ approve: z.boolean() }));
    if (answer.content?.approve) deployed.push(version);
    return { status: answer.status };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [DeployTool] })
class DeskApp {}

const servers: TestFetchServer[] = [];
let issuer: TestJwtIssuer;

beforeAll(async () => {
  issuer = await createTestJwtIssuer();
  (globalThis as Record<string, unknown>)['EdgeRuntime'] = 'test';
});

afterAll(async () => {
  delete (globalThis as Record<string, unknown>)['EdgeRuntime'];
  await disposeServers(servers);
});

async function startIsolate(elicitation: FrontMcpConfigInput['elicitation']): Promise<TestFetchServer> {
  const server = await createTestFetchServer({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      requireAudience: false,
    },
    tasks: { enabled: false },
    elicitation,
  } as FrontMcpConfigInput);
  servers.push(server);
  return server;
}

async function callTool(server: TestFetchServer, name: string, args: object): Promise<JsonRpcMessage> {
  const response = await server.handler(
    new Request('http://localhost/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
        authorization: `Bearer ${await issuer.sign({}, 'nour')}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
  const text = await response.text();
  const data = text.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(data?.slice('data:'.length) ?? text) as JsonRpcMessage;
}

describe('the elicitation fallback on an edge runtime without sessions', () => {
  it('refuses the call without a shared store, and says what to configure', async () => {
    const isolate = await startIsolate({ enabled: true });

    const { result } = await callTool(isolate, 'deploy', { version: 'v1' });

    expect(result).toMatchObject({ isError: true, _meta: { code: 'ELICITATION_NOT_SUPPORTED' } });
    expect(JSON.stringify(result?.['content'])).toMatch(/sessions.*elicitation\.redis.*cloudflare-d1/);
    expect(deployed).toEqual([]);
  });

  it('keeps the question in the D1 database of the persistent questions, for an answer at another isolate', async () => {
    const storage = { type: 'cloudflare-d1' as const, cloudflareD1: { database: createTestD1Database() } };
    const elicitation = { enabled: true, persistent: { storage } };
    const [asking, answering] = [await startIsolate(elicitation), await startIsolate(elicitation)];

    const told = await callTool(asking, 'deploy', { version: 'v2' });
    const pending = (told.result?.['_meta'] as { elicitationPending?: { elicitId: string } }).elicitationPending;
    const answer = { elicitId: pending?.elicitId, action: 'accept', content: { approve: true } };
    const answered = await callTool(answering, 'sendElicitationResult', answer);
    const repeated = await callTool(asking, 'sendElicitationResult', answer);

    expect(answered.result?.['structuredContent']).toEqual({ status: 'accept' });
    expect(repeated.result?.['isError']).toBe(true);
    expect(deployed).toEqual(['v2']);
  });
});
