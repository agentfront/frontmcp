/**
 * A persistent MCP session after its Durable Object restarted: a new server and transport, built with what the
 * object's storage kept. Driven the way the object runs it, `runHttpRequestFlowWeb` with the session's pair.
 */
import 'reflect-metadata';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { type Scope } from '../../scope/scope.instance';
import { persistentSessionCallerKey } from '../persistent-session-owner';
import { runHttpRequestFlowWeb } from '../web-fetch-handler';
import { buildPersistentWebStandardMcp } from '../web-standard-mcp';

const PROTOCOL = '2025-06-18';
const SESSION_ID = 'restarted-session';

const servers: TestFetchServer[] = [];
let issuer: TestJwtIssuer;

beforeAll(async () => {
  issuer = await createTestJwtIssuer();
});

afterAll(async () => {
  await disposeServers(servers);
});

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

type Send = (method: 'GET' | 'POST' | 'DELETE', sub: string, body?: unknown) => Promise<Response>;

/** The session as an instance started after a restart serves it: its owner is known, its transport is new. */
async function restartedSession(ownerSub: string): Promise<Send> {
  const server = await createTestFetchServer({
    info: { name: 'persistent-restart', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      requireAudience: false,
    },
  } as FrontMcpConfigInput);
  servers.push(server);
  const scope = server.instance.getScopes()[0] as Scope;
  const owner = persistentSessionCallerKey({ token: 'any', user: { iss: issuer.issuer, sub: ownerSub } } as never);
  const pair = await buildPersistentWebStandardMcp(scope, {
    sessionId: SESSION_ID,
    owner: { initial: owner, save: async () => undefined },
  });
  return async (method, sub, body) => {
    const response = await runHttpRequestFlowWeb(
      scope,
      new Request('http://localhost/', {
        method,
        headers: {
          accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL,
          'mcp-session-id': SESSION_ID,
          authorization: `Bearer ${await issuer.sign({}, sub)}`,
          ...(body !== undefined && { 'content-type': 'application/json' }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }),
      { persistent: pair },
    );
    if (!response) throw new Error('the flow produced no response');
    return response;
  };
}

const toolsList = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };
const initialize = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'desk-client', version: '1.0.0' } },
};

/** What a refused caller can tell apart: all of the answer but the id and time of this one error. */
async function readRefusal(response: Response) {
  const { id, error } = (await response.json()) as {
    id: unknown;
    error: { code: number; message: string; data: Record<string, unknown> };
  };
  const { errorId: _errorId, timestamp: _timestamp, ...data } = error.data;
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    id,
    error: { ...error, data },
  };
}

describe('a persistent session whose instance was built again, with nothing kept but its owner', () => {
  const requests = [
    ['POST', toolsList],
    ['GET', undefined],
    ['DELETE', undefined],
  ] as const;

  it.each(requests)('answers a %s of its owner 404, on which a client opens a new session', async (method, body) => {
    const send = await restartedSession('nour');

    const refusal = await readRefusal(await send(method, 'nour', body));

    expect(refusal).toMatchObject({
      status: 404,
      id: body?.id ?? null,
      error: { code: -32600, message: 'Session not found', data: { code: 'SESSION_NOT_FOUND' } },
    });
  });

  it.each(requests)('answers a %s of another caller the same', async (method, body) => {
    const send = await restartedSession('nour');

    const toOwner = await readRefusal(await send(method, 'nour', body));
    const toStranger = await readRefusal(await send(method, 'mallory', body));

    expect(toStranger).toEqual(toOwner);
  });

  it('lets its owner initialize it again', async () => {
    const send = await restartedSession('nour');

    const opened = await send('POST', 'nour', initialize);
    await opened.body?.cancel();
    const listed = await send('POST', 'nour', toolsList);

    expect([opened.status, listed.status]).toEqual([200, 200]);
    expect(await listed.text()).toContain('"ping"');
  });
});
