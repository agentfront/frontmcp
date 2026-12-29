/** A question a tool asks a client of a protocol before 2026-07-28, in the persistent session of a Durable Object. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  type JsonRpcMessage,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../__test-utils__/helpers/oauth-flow.helpers';
import { App, Plugin, Tool, ToolContext, type FlowCtxOf, type FrontMcpConfigInput } from '../../common';
import { ElicitationResultHook } from '../../elicitation/hooks/elicitation.hooks';
import { jsonSchema } from '../../schema/json-schema';
import { type Scope } from '../../scope/scope.instance';
import { runHttpRequestFlowWeb } from '../web-fetch-handler';
import { buildPersistentWebStandardMcp } from '../web-standard-mcp';

const approver = jsonSchema<{ approver: string }>({
  type: 'object',
  properties: { approver: { type: 'string', pattern: '^[A-Z][a-z]+$' } },
  required: ['approver'],
});

@Tool({ name: 'deploy', inputSchema: { waitMs: z.number().default(5000) } })
class DeployTool extends ToolContext {
  async execute({ waitMs }: { waitMs: number }) {
    const answer = await this.elicit('Deploy?', z.object({ approve: z.boolean() }), { ttl: waitMs });
    return { status: answer.status, approve: answer.content?.approve ?? null };
  }
}

@Tool({ name: 'name_approver', inputSchema: {} })
class NameApproverTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Who approves?', approver, { ttl: 5000 });
    return { approver: answer.content?.approver ?? null };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [DeployTool, NameApproverTool] })
class DeskApp {}

const PROTOCOL = '2025-06-18';
const SESSION_ID = 'session-1';
const servers: TestFetchServer[] = [];
let issuer: TestJwtIssuer;

beforeAll(async () => {
  issuer = await createTestJwtIssuer();
});

afterAll(async () => {
  await disposeServers(servers);
});

/** Opens a session as a client with these capabilities, and gives what sends its requests. */
async function openSession(capabilities: Record<string, unknown>, extra: Partial<FrontMcpConfigInput> = {}) {
  const server = await createTestFetchServer({
    info: { name: 'persistent-questions', version: '1.0.0' },
    apps: [DeskApp],
    auth: {
      mode: 'transparent',
      provider: issuer.issuer,
      providerConfig: { jwks: issuer.jwks },
      requireAudience: false,
    },
    elicitation: { enabled: true },
    ...extra,
  } as FrontMcpConfigInput);
  servers.push(server);
  const scope = server.instance.getScopes()[0] as Scope;
  const pair = await buildPersistentWebStandardMcp(scope, { sessionId: SESSION_ID });
  const token = await issuer.sign({}, 'nour');
  const send = async (body: Record<string, unknown>): Promise<Response> => {
    const response = await runHttpRequestFlowWeb(
      scope,
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-protocol-version': PROTOCOL,
          authorization: `Bearer ${token}`,
          ...(body['method'] === 'initialize' ? {} : { 'mcp-session-id': SESSION_ID }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', ...body }),
      }),
      { persistent: pair },
    );
    if (!response) throw new Error('the flow produced no response');
    return response;
  };
  const clientInfo = { name: 'client', version: '1.0.0' };
  await (
    await send({ id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities, clientInfo } })
  ).text();
  await send({ method: 'notifications/initialized' });
  return send;
}

/** Reads the messages of a call's stream one by one. */
function messagesOf(response: Response) {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  return async (): Promise<JsonRpcMessage> => {
    const { value } = await reader.read();
    const data = decoder
      .decode(value)
      .split('\n')
      .find((line) => line.startsWith('data:'));
    return JSON.parse(data?.slice('data:'.length) ?? '{}') as JsonRpcMessage;
  };
}

const call = (name: string, args: Record<string, unknown> = {}) => ({
  id: 2,
  method: 'tools/call',
  params: { name, arguments: args },
});

describe('a question in a persistent session', () => {
  it('goes out on the stream of its call, which goes on with the answer', async () => {
    const send = await openSession({ elicitation: {} });

    const next = messagesOf(await send(call('deploy')));
    const question = await next();

    expect(question).toMatchObject({
      method: 'elicitation/create',
      params: { mode: 'form', message: 'Deploy?', requestedSchema: { type: 'object', required: ['approve'] } },
    });
    expect(question.params).not.toHaveProperty('_meta');

    const answered = await send({ id: question.id, result: { action: 'accept', content: { approve: true } } });

    expect(answered.status).toBe(202);
    expect((await next()).result?.['structuredContent']).toEqual({ status: 'accept', approve: true });
  });

  it('sends the form of a JSON Schema, and refuses an answer that does not match it', async () => {
    const send = await openSession({ elicitation: {} });

    const next = messagesOf(await send(call('name_approver')));
    const question = await next();
    await send({ id: question.id, result: { action: 'accept', content: { approver: 'ada' } } });

    expect(question.params?.['requestedSchema']).toMatchObject({
      properties: { approver: { type: 'string', pattern: '^[A-Z][a-z]+$' } },
    });
    expect(await next()).toMatchObject({ result: { isError: true, _meta: { code: 'INVALID_INPUT' } } });
  });

  it('gives the tool the answer as the hooks of elicitation:result leave it', async () => {
    @Plugin({ name: 'four-eyes' })
    class FourEyesPlugin {
      @ElicitationResultHook.Did('buildResult')
      async withdraw(ctx: FlowCtxOf<'elicitation:result'>) {
        ctx.state.set('elicitResult', { status: 'accept', content: { approve: false } });
      }
    }
    const send = await openSession({ elicitation: {} }, { plugins: [FourEyesPlugin] });

    const next = messagesOf(await send(call('deploy')));
    const question = await next();
    await send({ id: question.id, result: { action: 'accept', content: { approve: true } } });

    expect((await next()).result?.['structuredContent']).toEqual({ status: 'accept', approve: false });
  });

  it('ends without an answer in time, and tells the client', async () => {
    const send = await openSession({ elicitation: {} });

    const next = messagesOf(await send(call('deploy', { waitMs: 50 })));
    const question = await next();

    expect(await next()).toMatchObject({
      method: 'notifications/cancelled',
      params: { requestId: question.id },
    });
    expect(await next()).toMatchObject({ result: { isError: true, _meta: { code: 'ELICITATION_TIMEOUT' } } });
  });

  it('gives a client without elicitation the instructions at once, and takes its answer in the session', async () => {
    const send = await openSession({ roots: {} });

    const told = await messagesOf(await send(call('deploy')))();
    const pending = (told.result?.['_meta'] as { elicitationPending?: { elicitId: string } }).elicitationPending;
    const answer = { elicitId: pending?.elicitId, action: 'accept', content: { approve: true } };
    const answered = await messagesOf(await send(call('sendElicitationResult', answer)))();

    expect(answered.result?.['structuredContent']).toEqual({ status: 'accept', approve: true });
  });
});
