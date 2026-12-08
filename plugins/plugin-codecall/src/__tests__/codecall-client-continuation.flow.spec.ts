/**
 * #1752: a CodeCall run a client signal stops (a tool's request for input, a credential the user must connect) is
 * kept paused at the stopped call, and the client's retry continues it: the calls that completed answer from the run's
 * journal and never run again, and only the stopped call and what follows run. Over protocol 2026-07-28 the retry
 * carries the run's continuation in its `requestState`; over 2025-11-25 the same request of the same owner continues
 * it. Two retries of one stop: one continues the run, the other is refused. Each call's requests for input have keys
 * of their own, so parallel calls never swap answers.
 */
import 'reflect-metadata';

import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';

import { z } from '@frontmcp/lazy-zod';
import { MCP_20260728_META, PROTOCOL_2026_07_28 } from '@frontmcp/protocol';
import {
  App,
  connect,
  createWebFetchHandler,
  FrontMcpInstance,
  LogLevel,
  Tool,
  ToolContext,
  ToolCredentialsRequiredError,
  type CallToolResult,
  type DirectClient,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import type { CodeCallPluginOptionsInput } from '../codecall.types';
import { CodeCallRunStore } from '../runs/run-record.store';

jest.setTimeout(30000);

const ran: string[] = [];
let githubConnected = false;

@Tool({
  name: 'orders.get',
  description: 'Reads an order',
  inputSchema: { id: z.string() },
  annotations: { readOnlyHint: true },
})
class GetOrderTool extends ToolContext {
  async execute({ id }: { id: string }) {
    ran.push('orders.get');
    return { id, total: 1250 };
  }
}

@Tool({
  name: 'orders.refund',
  description: 'Refunds part of an order',
  inputSchema: { id: z.string(), cents: z.number().int().positive() },
})
class RefundOrderTool extends ToolContext {
  async execute({ cents }: { id: string; cents: number }) {
    ran.push('orders.refund');
    return { refunded: cents };
  }
}

@Tool({ name: 'deploy.confirm', description: 'Asks the user to confirm a deploy', inputSchema: {} })
class ConfirmDeployTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Deploy to prod?', z.object({ ok: z.boolean() }));
    ran.push('deploy.confirm');
    return { confirmed: answer.status === 'accept' && answer.content?.ok === true };
  }
}

@Tool({ name: 'pick.color', description: 'Asks the user for a color', inputSchema: {} })
class PickColorTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Which color?', z.object({ value: z.string() }));
    ran.push('pick.color');
    return { color: answer.content?.value };
  }
}

@Tool({ name: 'pick.size', description: 'Asks the user for a size', inputSchema: {} })
class PickSizeTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Which size?', z.object({ value: z.string() }));
    ran.push('pick.size');
    return { size: answer.content?.value };
  }
}

@Tool({ name: 'github.deploy', description: 'Deploys with the GitHub credential', inputSchema: {} })
class DeployTool extends ToolContext {
  async execute() {
    if (!githubConnected) {
      throw new ToolCredentialsRequiredError({
        toolId: 'github.deploy',
        providers: ['github'],
        authUrl: 'https://github.example/connect',
      });
    }
    ran.push('github.deploy');
    return { deployed: true };
  }
}

@Tool({
  name: 'orders.export',
  description: 'Exports every order',
  inputSchema: {},
  annotations: { readOnlyHint: true },
})
class ExportOrdersTool extends ToolContext {
  async execute() {
    ran.push('orders.export');
    return { csv: 'o'.repeat(4096) };
  }
}

@Tool({
  name: 'users.close',
  description: 'Closes a user account for good',
  inputSchema: { id: z.string() },
  annotations: { destructiveHint: true },
})
class CloseUserTool extends ToolContext {
  async execute({ id }: { id: string }) {
    ran.push('users.close');
    return { closed: id };
  }
}

const TOOLS = [
  ExportOrdersTool,
  GetOrderTool,
  RefundOrderTool,
  ConfirmDeployTool,
  PickColorTool,
  PickSizeTool,
  DeployTool,
  CloseUserTool,
];

function appWith(options: CodeCallPluginOptionsInput) {
  @App({
    id: 'ops',
    name: 'Ops',
    tools: TOOLS,
    plugins: [CodeCallPlugin.init({ mode: 'codecall_only', runs: { storage: { type: 'memory' } }, ...options })],
  })
  class OpsApp {}
  return OpsApp;
}

interface RunAnswer {
  status: string;
  runId?: string;
  result?: unknown;
  paused?: { call: { position: number; tool: string } };
  error?: { message?: string };
}

interface WireAnswer {
  result?: {
    resultType?: string;
    inputRequests?: Record<string, { method: string; params: Record<string, unknown> }>;
    requestState?: string;
    structuredContent?: RunAnswer;
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    _meta?: { code?: string };
  };
  error?: { message: string; data?: { code?: string } };
}

const ISSUER = 'https://auth.codecall-continuation.test';

interface Issuer {
  jwks: { keys: JWK[] };
  tokenFor(subject: string): Promise<string>;
}

async function createIssuer(): Promise<Issuer> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: 'spec-key', alg: 'RS256', use: 'sig' };
  return {
    jwks: { keys: [jwk] },
    tokenFor: (subject) =>
      new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'spec-key' })
        .setIssuer(ISSUER)
        .setSubject(subject)
        .setIssuedAt()
        .setExpirationTime('10m')
        .sign(privateKey),
  };
}

type Handler = (request: Request) => Promise<Response>;

async function startServer(issuer: Issuer, options: CodeCallPluginOptionsInput = {}): Promise<Handler> {
  const instance = await FrontMcpInstance.createForGraph({
    info: { name: 'codecall-client-continuation', version: '1.0.0' },
    apps: [appWith(options)],
    logging: { level: LogLevel.Off },
    elicitation: { enabled: true },
    auth: { mode: 'transparent', provider: ISSUER, providerConfig: { jwks: issuer.jwks }, requireAudience: false },
  });
  return createWebFetchHandler(instance.getScopes()[0] as Parameters<typeof createWebFetchHandler>[0]);
}

/** One 2026-07-28 `tools/call`, signed in with `token`, that declares form and URL elicitation. */
async function call(
  handler: Handler,
  token: string,
  name: string,
  args: Record<string, unknown>,
  retry?: { inputResponses: Record<string, unknown>; requestState?: string },
): Promise<WireAnswer> {
  const response = await handler(
    new Request('http://localhost/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'mcp-protocol-version': PROTOCOL_2026_07_28,
        'mcp-method': 'tools/call',
        'mcp-name': name,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          ...retry,
          _meta: {
            [MCP_20260728_META.protocolVersion]: PROTOCOL_2026_07_28,
            [MCP_20260728_META.clientInfo]: { name: 'spec-client', version: '1.0.0' },
            [MCP_20260728_META.clientCapabilities]: { elicitation: { form: {}, url: {} } },
          },
        },
      }),
    }),
  );
  return (await response.json()) as WireAnswer;
}

/** The retry of `asked` that answers each of its requests with `answer(key, request)`. */
function retryOf(
  asked: WireAnswer,
  answer: (key: string, params: Record<string, unknown>) => Record<string, unknown>,
): { inputResponses: Record<string, unknown>; requestState?: string } {
  const requests = Object.entries(asked.result?.inputRequests ?? {});
  return {
    inputResponses: Object.fromEntries(requests.map(([key, request]) => [key, answer(key, request.params)])),
    requestState: asked.result?.requestState,
  };
}

const ACCEPT = { action: 'accept', content: { ok: true } };
const codeOf = (answer: WireAnswer) => answer.result?._meta?.code ?? answer.error?.data?.code;
/** A write, then a call that asks for input; each test's own `order`, so no test continues another's stopped run. */
const refundThenConfirm = (order: string) =>
  `await callTool('orders.refund', { id: '${order}', cents: 5 });\nreturn await callTool('deploy.confirm', {});`;

describe('CodeCall: a run a client signal stops, continued by the retry (2026-07-28)', () => {
  let issuer: Issuer;
  let handler: Handler;
  let ada: string;
  let bob: string;

  beforeAll(async () => {
    issuer = await createIssuer();
    handler = await startServer(issuer);
    ada = await issuer.tokenFor('ada');
    bob = await issuer.tokenFor('bob');
  });

  beforeEach(() => {
    ran.length = 0;
    githubConnected = false;
  });

  afterEach(() => jest.restoreAllMocks());

  it('asks under the run and call, and the retry runs only the stopped call: the write before it runs once', async () => {
    const script = refundThenConfirm('order-1');
    const asked = await call(handler, ada, 'codecall.execute', { script });

    expect(asked.result?.resultType).toBe('input_required');
    expect(Object.keys(asked.result?.inputRequests ?? {})).toEqual([
      expect.stringMatching(/^codecall\/[0-9a-f-]{36}\/2\/elicitation-1$/),
    ]);
    expect(ran).toEqual(['orders.refund']);

    const answered = await call(
      handler,
      ada,
      'codecall.execute',
      { script },
      retryOf(asked, () => ACCEPT),
    );

    expect(answered.result?.structuredContent).toMatchObject({ status: 'ok', result: { confirmed: true } });
    expect(ran).toEqual(['orders.refund', 'deploy.confirm']);
    const { runId } = answered.result?.structuredContent ?? {};
    expect(Object.keys(asked.result?.inputRequests ?? {})[0]).toContain(`codecall/${runId}/`);
    const status = await call(handler, ada, 'codecall.status', { runId });
    expect(status.result?.structuredContent).toMatchObject({ status: 'ok', calls: 2 });
  });

  it('continues a resumed run that asks when the retry of codecall.resume answers', async () => {
    const script =
      "const order = await callTool('orders.get', { id: 'o1' });\n" +
      "await callTool('orders.refund', { id: 'o1', cents: -order.total });\n" +
      "return await callTool('deploy.confirm', {});";
    const paused = (await call(handler, ada, 'codecall.execute', { script })).result?.structuredContent;
    expect(paused).toMatchObject({ paused: { call: { position: 2, tool: 'orders.refund' } } });
    const resume = { runId: paused?.runId, arguments: { id: 'o1', cents: 5 } };

    const asked = await call(handler, ada, 'codecall.resume', resume);

    expect(asked.result?.resultType).toBe('input_required');
    const answered = await call(
      handler,
      ada,
      'codecall.resume',
      resume,
      retryOf(asked, () => ACCEPT),
    );
    expect(answered.result?.structuredContent).toMatchObject({ status: 'ok', result: { confirmed: true } });
    expect(ran).toEqual(['orders.get', 'orders.refund', 'deploy.confirm']);
  });

  it('gives each of two parallel calls its own answer, whatever order they ask in', async () => {
    const script =
      "return await parallel(['color', 'size'], (what) =>\n" +
      "  what === 'color' ? callTool('pick.color', {}) : callTool('pick.size', {}),\n" +
      ');';

    const asked = await call(handler, ada, 'codecall.execute', { script });

    const keys = Object.keys(asked.result?.inputRequests ?? {}).sort();
    expect(keys).toEqual([expect.stringMatching(/\/1\/elicitation-1$/), expect.stringMatching(/\/2\/elicitation-1$/)]);
    const answered = await call(
      handler,
      ada,
      'codecall.execute',
      { script },
      retryOf(asked, (_key, params) => ({
        action: 'accept',
        content: { value: params['message'] === 'Which color?' ? 'red' : 'XL' },
      })),
    );

    expect(answered.result?.structuredContent).toMatchObject({
      status: 'ok',
      result: [{ color: 'red' }, { size: 'XL' }],
    });
    expect(ran.sort()).toEqual(['pick.color', 'pick.size']);
  });

  it('continues the run once for two concurrent retries, and refuses the other', async () => {
    const script = refundThenConfirm('order-4');
    const asked = await call(handler, ada, 'codecall.execute', { script });
    const retry = retryOf(asked, () => ACCEPT);

    const answers = await Promise.all([
      call(handler, ada, 'codecall.execute', { script }, retry),
      call(handler, ada, 'codecall.execute', { script }, retry),
    ]);

    const continued = answers.filter((answer) => answer.result?.structuredContent?.status === 'ok');
    const refused = answers.filter((answer) => codeOf(answer) === 'RUN_NOT_PAUSED');
    expect([continued.length, refused.length]).toEqual([1, 1]);
    expect(ran).toEqual(['orders.refund', 'deploy.confirm']);
  });

  it('refuses a retry sent again after the run completed, and runs nothing', async () => {
    const script = refundThenConfirm('order-5');
    const asked = await call(handler, ada, 'codecall.execute', { script });
    const retry = retryOf(asked, () => ACCEPT);
    await call(handler, ada, 'codecall.execute', { script }, retry);

    const again = await call(handler, ada, 'codecall.execute', { script }, retry);

    expect(codeOf(again)).toBe('RUN_NOT_PAUSED');
    expect(ran).toEqual(['orders.refund', 'deploy.confirm']);
  });

  it("never lets another caller continue the run: its requestState is refused, and the run stays the owner's", async () => {
    const script = refundThenConfirm('order-6');
    const asked = await call(handler, ada, 'codecall.execute', { script });
    const [key] = Object.keys(asked.result?.inputRequests ?? {});
    const runId = key.split('/')[1];

    const stranger = await call(
      handler,
      bob,
      'codecall.resume',
      { runId },
      retryOf(asked, () => ACCEPT),
    );
    expect(codeOf(stranger)).toBe('RUN_NOT_FOUND');
    const strangerRetry = await call(
      handler,
      bob,
      'codecall.execute',
      { script },
      retryOf(asked, () => ACCEPT),
    );

    // Bob's request is a run of his own, which asks under its own run id
    expect(strangerRetry.result?.resultType).toBe('input_required');
    expect(Object.keys(strangerRetry.result?.inputRequests ?? {})[0]).not.toContain(runId);
    const status = await call(handler, ada, 'codecall.status', { runId });
    expect(status.result?.structuredContent).toMatchObject({ status: 'paused', paused: { call: { position: 2 } } });
  });

  it('ends a retry whose replay diverges from the journal with RUN_DIVERGED, running nothing live', async () => {
    const script = refundThenConfirm('order-7');
    const asked = await call(handler, ada, 'codecall.execute', { script });
    const readPaused = CodeCallRunStore.prototype.readPaused;
    jest.spyOn(CodeCallRunStore.prototype, 'readPaused').mockImplementation(async function (
      this: CodeCallRunStore,
      ...args
    ) {
      const run = await readPaused.apply(this, args);
      return run && { ...run, journal: run.journal.map((entry) => ({ ...entry, argumentsHash: '0'.repeat(64) })) };
    });

    const answered = await call(
      handler,
      ada,
      'codecall.execute',
      { script },
      retryOf(asked, () => ACCEPT),
    );

    expect(JSON.stringify(answered.result?.structuredContent)).toContain('diverged from its journal');
    expect(answered.result?.structuredContent?.status).not.toBe('ok');
    expect(ran).toEqual(['orders.refund']);
  });

  it('asks for a connection by URL elicitation, and the retry after it runs the deploy without the refund again', async () => {
    const script =
      "await callTool('orders.refund', { id: 'o1', cents: 5 });\nreturn await callTool('github.deploy', {});";

    const asked = await call(handler, ada, 'codecall.execute', { script });

    expect(asked.result?.resultType).toBe('input_required');
    expect(asked.result?.inputRequests?.['connect-github']?.params).toMatchObject({ mode: 'url' });
    githubConnected = true;
    const answered = await call(
      handler,
      ada,
      'codecall.execute',
      { script },
      retryOf(asked, () => ({ action: 'accept' })),
    );

    expect(answered.result?.structuredContent).toMatchObject({ status: 'ok', result: { deployed: true } });
    expect(ran).toEqual(['orders.refund', 'github.deploy']);
  });
});

describe("CodeCall: its own question about a person's approval, answered by the retry (2026-07-28)", () => {
  beforeEach(() => {
    ran.length = 0;
  });

  it('keeps the run paused at the call, and the approving retry runs it without the write before it again', async () => {
    const issuer = await createIssuer();
    const handler = await startServer(issuer, { review: {} });
    const token = await issuer.tokenFor('ada');
    const script =
      "await callTool('orders.refund', { id: 'o-approval', cents: 5 });\n" +
      "const id = 'u' + '3';\nawait callTool('users.close', { id });\nreturn 'closed';";

    const asked = await call(handler, token, 'codecall.execute', { script });

    expect(asked.result?.resultType).toBe('input_required');
    expect(Object.keys(asked.result?.inputRequests ?? {})).toEqual([
      expect.stringMatching(/^codecall\/[0-9a-f-]{36}\/2\/approval\/elicitation-1$/),
    ]);
    const approved = await call(
      handler,
      token,
      'codecall.execute',
      { script },
      retryOf(asked, () => ({ action: 'accept', content: { approve: true } })),
    );

    expect(approved.result?.structuredContent).toMatchObject({ status: 'ok', result: 'closed' });
    expect(ran).toEqual(['orders.refund', 'users.close']);
  });
});

describe('CodeCall: limits on a run a client signal stopped (2026-07-28)', () => {
  let issuer: Issuer;

  beforeAll(async () => {
    issuer = await createIssuer();
  });

  beforeEach(() => {
    ran.length = 0;
  });

  it('refuses a retry past the pause with RUN_NOT_FOUND, and runs nothing again', async () => {
    const script = refundThenConfirm('order-9');
    const handler = await startServer(issuer, { runs: { storage: { type: 'memory' }, pause: { waitSeconds: 1 } } });
    const token = await issuer.tokenFor('ada');
    const asked = await call(handler, token, 'codecall.execute', { script });
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const late = await call(
      handler,
      token,
      'codecall.execute',
      { script },
      retryOf(asked, () => ACCEPT),
    );

    expect(codeOf(late)).toBe('RUN_NOT_FOUND');
    expect(ran).toEqual(['orders.refund']);
  });

  it('asks without pausing when the record cannot hold the run and only reads ran, and the retry runs it again', async () => {
    const handler = await startServer(issuer, { runs: { storage: { type: 'memory' }, maxRecordBytes: 2048 } });
    const token = await issuer.tokenFor('ada');
    const script = "await callTool('orders.export', {});\nreturn await callTool('deploy.confirm', {});";
    const asked = await call(handler, token, 'codecall.execute', { script });
    const [key] = Object.keys(asked.result?.inputRequests ?? {});
    const runId = key.split('/')[1];

    const resumed = await call(handler, token, 'codecall.resume', { runId });
    const answered = await call(
      handler,
      token,
      'codecall.execute',
      { script },
      retryOf(asked, () => ACCEPT),
    );

    expect(codeOf(resumed)).toBe('RUN_NOT_PAUSED');
    expect(JSON.stringify(resumed.result)).toContain('repeats only reads');
    expect(answered.result?.structuredContent).toMatchObject({ status: 'ok', runId, result: { confirmed: true } });
    expect(ran).toEqual(['orders.export', 'orders.export', 'deploy.confirm']);
  });

  it('counts the stopped call against a budget once, across the stop and the retry', async () => {
    const script = refundThenConfirm('order-10');
    const budgets = {
      limits: [
        {
          name: 'two-calls',
          counts: 'toolCalls' as const,
          limit: 2,
          windowSeconds: 3600,
          onExceeded: 'denied' as const,
        },
      ],
      storage: { type: 'memory' as const },
    };
    const handler = await startServer(issuer, { budgets });
    const token = await issuer.tokenFor('ada');
    const asked = await call(handler, token, 'codecall.execute', { script });

    const answered = await call(
      handler,
      token,
      'codecall.execute',
      { script },
      retryOf(asked, () => ACCEPT),
    );

    expect(answered.result?.structuredContent).toMatchObject({ status: 'ok', result: { confirmed: true } });
    expect(ran).toEqual(['orders.refund', 'deploy.confirm']);
  });
});

describe('CodeCall: a run a client signal stopped, continued by the same request (2025-11-25)', () => {
  let client: DirectClient;

  beforeAll(async () => {
    client = await connect(
      {
        info: { name: 'codecall-continuation-2025', version: '1.0.0' },
        apps: [appWith({})],
        logging: { level: LogLevel.Off },
      },
      { session: { id: 'continuation-2025-session', user: { sub: 'ada' } } },
    );
  });

  afterAll(async () => {
    await client.close();
  });

  beforeEach(() => {
    ran.length = 0;
    githubConnected = false;
  });

  const DEPLOY_AFTER_REFUND = (marker: string) =>
    `await callTool('orders.refund', { id: '${marker}', cents: 5 });\nreturn await callTool('github.deploy', {});`;

  const execute = async (script: string): Promise<{ code?: string; answer?: RunAnswer }> => {
    try {
      const result = (await client.callTool('codecall.execute', { script })) as CallToolResult;
      if (result.isError) return { code: (result._meta as { code?: string } | undefined)?.code };
      return { answer: result.structuredContent as unknown as RunAnswer };
    } catch (error: unknown) {
      return { code: (error as { data?: { code?: string } }).data?.code };
    }
  };

  it('continues the run when the same script comes again once the user connected, without the refund again', async () => {
    const script = DEPLOY_AFTER_REFUND('o-2025-a');
    expect((await execute(script)).code).toBe('TOOL_CREDENTIALS_REQUIRED');
    githubConnected = true;

    const continued = await execute(script);

    expect(continued.answer).toMatchObject({ status: 'ok', result: { deployed: true } });
    expect(ran).toEqual(['orders.refund', 'github.deploy']);
  });

  it('continues the run once for two concurrent same requests, and refuses the other', async () => {
    const script = DEPLOY_AFTER_REFUND('o-2025-b');
    await execute(script);
    githubConnected = true;

    const answers = await Promise.all([execute(script), execute(script)]);

    expect(answers.filter(({ answer }) => answer?.status === 'ok')).toHaveLength(1);
    expect(answers.filter(({ code }) => code === 'RUN_NOT_PAUSED')).toHaveLength(1);
    expect(ran).toEqual(['orders.refund', 'github.deploy']);
  });

  it('runs a script that is not linked to a stopped run as a new run', async () => {
    const script = DEPLOY_AFTER_REFUND('o-2025-c');
    await execute(script);
    githubConnected = true;

    const other = await execute(`${script}\n// another script`);

    expect(other.answer).toMatchObject({ status: 'ok' });
    expect(ran).toEqual(['orders.refund', 'orders.refund', 'github.deploy']);
  });
});
