/**
 * A background task runs its tool for every signed-in caller, however the identity provider writes their subject, with
 * all that the tool calls: another tool, and an agent that reads a resource and a prompt. It does so in the server and
 * in a worker process of its own (`tasks.runner: 'cli'`).
 */
import 'reflect-metadata';

import * as http from 'node:http';
import { type AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { mkdtemp, rm } from '@frontmcp/utils';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type TestFetchServer,
  type TestJwtIssuer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { disposeServers } from '../../../__test-utils__/helpers/oauth-flow.helpers';
import {
  Agent,
  AgentContext,
  App,
  Prompt,
  PromptContext,
  Provider,
  ProviderScope,
  Resource,
  ResourceContext,
  Tool,
  ToolContext,
  type AgentLlmAdapter,
  type FrontMcpConfigInput,
} from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { type Scope } from '../../../scope/scope.instance';
import { executeTaskWorker } from '../../../task/runtime/execute-task';
import { taskOwnerOf } from '../../../task/task-owner';
import { STATELESS_SESSION_ID } from '../../transport.types';

jest.setTimeout(30_000);

const TASKS_EXT = { extensions: { 'io.modelcontextprotocol/tasks': {} } };
const SUBJECTS = ['auth0|nour', 'google-oauth2|1042', 'nour@example.com', 'https://idp.example.com/users/nour'];

let cartsBuilt = 0;

@Provider({ name: 'cart', scope: ProviderScope.CONTEXT })
class Cart {
  readonly number = ++cartsBuilt;
}

@Resource({ name: 'shelf', uri: 'library://shelf', mimeType: 'text/plain' })
class ShelfResource extends ResourceContext {
  async execute(uri: string) {
    return { contents: [{ uri, text: 'three books' }] };
  }
}

@Prompt({ name: 'greeting', arguments: [] })
class GreetingPrompt extends PromptContext {
  async execute() {
    return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'Good evening' } }] };
  }
}

/** Reads the resource and the prompt, then answers with what it read. */
const librarian: AgentLlmAdapter = {
  completion: async ({ messages }) => {
    const read = messages.filter(({ role }) => role === 'tool').map(({ content }) => content);
    if (read.length > 0) return { content: read.join(' / '), finishReason: 'stop' };
    return {
      content: null,
      finishReason: 'tool_calls',
      toolCalls: [
        { id: 'one', name: 'read_resource', arguments: { uri: 'library://shelf' } },
        { id: 'two', name: 'get_prompt', arguments: { name: 'greeting' } },
      ],
    };
  },
};

@Agent({
  name: 'librarian',
  systemInstructions: 'Read.',
  inputSchema: {},
  llm: { adapter: librarian },
  resources: [ShelfResource],
  prompts: [GreetingPrompt],
})
class LibrarianAgent extends AgentContext {}

@Tool({ name: 'step', inputSchema: {} })
class StepTool extends ToolContext {
  async execute() {
    return { done: true };
  }
}

@Tool({ name: 'report', inputSchema: {}, execution: { taskSupport: 'optional' } })
class ReportTool extends ToolContext {
  async execute() {
    const step = await this.callTool('step', {});
    const agent = await this.callTool('invoke_librarian', {});
    return {
      subject: this.context.authInfo.user?.sub,
      cart: this.get(Cart).number,
      step: step.structuredContent,
      agent: JSON.stringify(agent.content),
    };
  }
}

@App({
  id: 'library',
  name: 'Library',
  tools: [ReportTool, StepTool],
  agents: [LibrarianAgent],
  providers: [Cart],
})
class LibraryApp {}

type Post = (init: RequestInit) => Promise<Response>;

interface Task {
  status: string;
  result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
}

describe('the caller of a background task', () => {
  const servers: TestFetchServer[] = [];
  let server: TestFetchServer;
  let issuer: TestJwtIssuer;
  let host: http.Server | undefined;

  const config = (tasks = {}) =>
    ({
      info: { name: 'library', version: '1.0.0' },
      apps: [LibraryApp],
      tasks: { enabled: true, defaultPollIntervalMs: 20, ...tasks },
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        expectedAudience: 'library',
        providerConfig: { jwks: issuer.jwks },
      },
    }) as FrontMcpConfigInput;

  beforeAll(async () => {
    issuer = await createTestJwtIssuer('https://idp.example.com');
    server = await createTestFetchServer(config());
    servers.push(server);
  });

  afterAll(async () => {
    host?.closeAllConnections();
    await new Promise<void>((resolve) => (host ? host.close(() => resolve()) : resolve()));
    await disposeServers(servers);
  });

  async function call(token: string, method: string, params: Record<string, unknown>, headers = {}) {
    const { message } = await rpc20260728(server.handler, method, params, {
      headers: { authorization: `Bearer ${token}`, ...headers },
      capabilities: TASKS_EXT,
    });
    return message;
  }

  /** The same server on Node's HTTP host, which keeps sessions. */
  async function nodeHost(): Promise<Post> {
    const handler = (await FrontMcpInstance.createHandler(config())) as http.RequestListener;
    host = http.createServer(handler);
    await new Promise<void>((resolve) => host?.listen(0, '127.0.0.1', resolve));
    const { port } = host.address() as AddressInfo;
    return (init) => fetch(`http://127.0.0.1:${port}/`, init);
  }

  async function runTask(subject: string, headers = {}): Promise<Task> {
    const token = await issuer.sign({ aud: 'library' }, subject);
    const { result } = await call(token, 'tools/call', { name: 'report', arguments: {} }, headers);
    const { taskId } = result?.['task'] as { taskId: string };
    for (let read = 0; read < 500; read++) {
      const task = (await call(token, 'tasks/get', { taskId })).result as unknown as Task;
      if (task.status !== 'working') return task;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('the task did not end');
  }

  it.each(SUBJECTS)('runs the tool, and all it calls, for the subject %s', async (subject) => {
    const { status, result } = await runTask(subject);

    expect(result?.structuredContent).toEqual({
      subject,
      cart: expect.any(Number),
      step: { done: true },
      agent: expect.stringMatching(/three books.*Good evening/),
    });
    expect(status).toBe('completed');
  });

  it.each(SUBJECTS)('runs all of it in a worker process, for the subject %s', async (subject) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-task-caller-'));
    try {
      const workerConfig = config({ sqlite: { path: path.join(dir, 'tasks.db') } });
      const starter = await createTestFetchServer(workerConfig);
      servers.push(starter);
      const store = (starter.instance.getScopes()[0] as Scope).taskStore;
      const owner = taskOwnerOf({ sessionId: STATELESS_SESSION_ID, clientId: subject }) ?? '';
      const now = Date.now();
      await store?.create({
        taskId: 'handed-over',
        sessionId: owner,
        status: 'working',
        createdAt: new Date(now).toISOString(),
        lastUpdatedAt: new Date(now).toISOString(),
        ttlMs: 60_000,
        expiresAt: now + 60_000,
        request: { method: 'tools/call', params: { name: 'report', arguments: {} } },
        scopeId: (starter.instance.getScopes()[0] as Scope).id,
        surface: 'mcp',
      });

      await executeTaskWorker(workerConfig, 'handed-over');

      const outcome = JSON.stringify((await store?.get('handed-over', owner))?.outcome);
      expect(outcome).toContain('"step":{"done":true}');
      expect(outcome).toMatch(/three books.*Good evening/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gives each caller's task provider instances of its own, also when both send the same session header", async () => {
    const headers = { 'mcp-session-id': 'a-session-of-nobody' };
    const [first, second] = [await runTask('auth0|nour', headers), await runTask('auth0|omar', headers)];
    const carts = [first, second].map(({ result }) => result?.structuredContent?.['cart']);

    expect(carts).toEqual([expect.any(Number), expect.any(Number)]);
    expect(carts[0]).not.toBe(carts[1]);
  });

  it('runs under protocol 2025-11-25, in the session of the caller', async () => {
    const post = await nodeHost();
    const token = await issuer.sign({ aud: 'library' }, 'auth0|nour');
    let sessionId: string | null = null;
    let nextId = 1;
    const send = async (method: string, params: Record<string, unknown>) => {
      const response = await post({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
          'mcp-protocol-version': '2025-11-25',
          ...(sessionId && { 'mcp-session-id': sessionId }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
      });
      sessionId ??= response.headers.get('mcp-session-id');
      const text = await response.text();
      const data = text.startsWith('{') ? text : text.split('\n').find((line) => line.startsWith('data: {'));
      return (JSON.parse(data?.replace(/^data: /, '') ?? '{}') as { result?: Record<string, unknown> }).result;
    };
    const clientInfo = { name: 'spec', version: '1.0.0' };
    await send('initialize', { protocolVersion: '2025-11-25', capabilities: { tasks: {} }, clientInfo });
    const created = await send('tools/call', { name: 'report', arguments: {}, task: {} });
    const { taskId } = created?.['task'] as { taskId: string };

    const result = await send('tasks/result', { taskId });
    expect(result?.['structuredContent']).toMatchObject({ subject: 'auth0|nour', step: { done: true } });
  });
});
