/**
 * A task of protocol 2026-07-28 runs for every signed-in caller, however the identity provider writes their subject:
 * in the server itself, and handed over to where a Worker runs it. The task belongs to the caller, and its run has the id
 * of a request in place of a session, as any call of this protocol.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';
import { setWorkerBindings } from '@frontmcp/utils';

import { TestRunHost } from '../../../__test-utils__/helpers/background-run-host.helpers';
import { createTestWorkerBindings } from '../../../__test-utils__/helpers/cloudflare-stores.helpers';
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
  Job,
  JobContext,
  Tool,
  ToolContext,
  type AgentLlmAdapter,
  type FrontMcpConfigInput,
} from '../../../common';
import { type Scope } from '../../../scope/scope.instance';
import { TASKS_CLIENT_CAPABILITY } from '../index';

// The first case starts a server whose code is not compiled yet
jest.setTimeout(30_000);

const SUBJECTS = [
  'nour-1',
  'auth0|nour',
  'google-oauth2|1042',
  'nour@example.com',
  'https://idp.example.com/users/nour',
  'Nour El Din',
  'نور',
];

const seen: Array<Record<string, unknown>> = [];
const llm: AgentLlmAdapter = { completion: async () => ({ content: 'summarized', finishReason: 'stop' }) };

@Agent({ name: 'summarizer', systemInstructions: 'Summarize.', inputSchema: {}, llm: { adapter: llm } })
class SummarizerAgent extends AgentContext {}

@Job({ name: 'count', inputSchema: {}, outputSchema: { rows: z.number() } })
class CountJob extends JobContext {
  async execute() {
    return { rows: 3 };
  }
}

@Tool({ name: 'step', inputSchema: {} })
class StepTool extends ToolContext {
  async execute() {
    return { done: true };
  }
}

@Tool({ name: 'report', inputSchema: {}, execution: { taskSupport: 'required' } })
class ReportTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('For how many nights?', z.object({ nights: z.number() }));
    const parts = [
      await this.callTool('step', {}),
      await this.callTool('invoke_summarizer', {}),
      await this.callTool('execute_job', { name: 'count' }),
    ];
    seen.push({
      user: this.context.authInfo.user?.sub,
      session: this.authInfo.sessionId,
      failedParts: parts.filter(({ isError }) => isError),
    });
    return { nights: (answer.content as { nights: number }).nights };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [ReportTool, StepTool], agents: [SummarizerAgent], jobs: [CountJob] })
class DeskApp {}

const servers: TestFetchServer[] = [];
let issuer: TestJwtIssuer;
let server: TestFetchServer;
let runs: TestRunHost | undefined;

async function startServer(options: Record<string, unknown>): Promise<TestFetchServer> {
  const started = await createTestFetchServer(
    {
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      elicitation: { enabled: true },
      jobs: { enabled: true },
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        expectedAudience: 'desk',
        providerConfig: { jwks: issuer.jwks },
      },
      ...options,
    } as FrontMcpConfigInput,
    runs && { backgroundRuns: runs },
  );
  servers.push(started);
  return started;
}

async function call(token: string, method: string, params: Record<string, unknown>) {
  const { message } = await rpc20260728(server.handler, method, params, {
    headers: { authorization: `Bearer ${token}` },
    capabilities: { ...TASKS_CLIENT_CAPABILITY, elicitation: {} },
  });
  return message;
}

/** The task once its run paused or ended; a run that was handed over is started first. */
async function settledTask(token: string, taskId: string): Promise<Record<string, unknown> | undefined> {
  await runs?.start();
  for (let read = 0; read < 200; read++) {
    const { result } = await call(token, 'tasks/get', { taskId });
    if (result?.['status'] !== 'working') return result;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('The task did not settle');
}

const secretBefore = process.env['MCP_SESSION_SECRET'];

beforeAll(async () => {
  issuer = await createTestJwtIssuer('https://idp.example.com');
});

beforeEach(() => {
  process.env['MCP_SESSION_SECRET'] = 'tasks-any-subject-spec-secret-0123456789';
  seen.length = 0;
});

afterEach(async () => {
  await disposeServers(servers);
  setWorkerBindings({});
  runs = undefined;
  if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
  else process.env['MCP_SESSION_SECRET'] = secretBefore;
});

const places: Array<[string, () => Promise<void>]> = [
  [
    'the server itself',
    async () => {
      server = await startServer({ tasks: { enabled: true } });
    },
  ],
  [
    'the object of its run',
    async () => {
      setWorkerBindings(createTestWorkerBindings());
      const store = { type: 'cloudflare-d1' };
      const options = { tasks: { storage: store }, jobs: { enabled: true, store } };
      const scopes: Scope[] = [];
      runs = new TestRunHost(() => scopes);
      server = await startServer(options);
      scopes.push(...((await startServer(options)).instance.getScopes() as Scope[]));
    },
  ],
];

describe.each(places)('a task that runs in %s', (_, start) => {
  it.each(SUBJECTS)('runs, asks and ends for the subject %s, and is found by nobody else', async (subject) => {
    await start();
    const token = await issuer.sign({ aud: 'desk' }, subject);
    const other = await issuer.sign({ aud: 'desk' }, `${subject}x`);

    const created = await call(token, 'tools/call', { name: 'report', arguments: {} });
    const { taskId } = created.result as { taskId: string };
    const paused = await settledTask(token, taskId);
    expect(paused).toMatchObject({ status: 'input_required' });
    const [question] = Object.keys(paused?.['inputRequests'] as object);
    const inputResponses = { [question]: { action: 'accept', content: { nights: 2 } } };
    expect((await call(other, 'tasks/update', { taskId, inputResponses })).error).toMatchObject({ code: -32602 });
    await call(token, 'tasks/update', { taskId, inputResponses });

    expect(await settledTask(token, taskId)).toMatchObject({
      status: 'completed',
      result: { structuredContent: { nights: 2 } },
    });
    expect(seen).toEqual([{ user: subject, session: expect.stringMatching(/^anon:/), failedParts: [] }]);
    for (const method of ['tasks/get', 'tasks/cancel']) {
      expect((await call(other, method, { taskId })).error).toMatchObject({ code: -32602 });
    }
  });
});
