/** E2E: elicitation, persistent questions and their inbox on a Worker with two isolates, in local workerd. */
import {
  ElicitationWorker,
  messagesOf,
  PUBLIC_ORIGIN,
  type Replica,
  type RpcMessage,
} from './helpers/elicitation-worker';

const BUILD_TIMEOUT_MS = 170_000;
const OLDER_PROTOCOL = '2025-06-18';
const PROTOCOL = '2026-07-28';
const ACCEPT = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

let worker: ElicitationWorker;
let nour: string;

/** One call of a client on 2026-07-28; `retry` carries its answers to a question, and `signal` ends its request. */
async function callTool(
  replica: Replica,
  name: string,
  args: object = {},
  retry: object = {},
  signal?: AbortSignal,
): Promise<RpcMessage> {
  const response = await worker.fetch(replica, '/mcp', {
    method: 'POST',
    signal,
    headers: {
      ...ACCEPT,
      authorization: `Bearer ${nour}`,
      'mcp-protocol-version': PROTOCOL,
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
          'io.modelcontextprotocol/protocolVersion': PROTOCOL,
          'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
        },
      },
    }),
  });
  const text = await response.text();
  const data = text.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(data?.slice('data:'.length) ?? text) as RpcMessage;
}

/** Opens a session as a client on 2025-06-18 with these capabilities, and gives what sends its messages. */
async function openSession(capabilities: object) {
  let sessionId: string | null = null;
  const send = (replica: Replica, message: object): Promise<Response> =>
    worker.fetch(replica, '/mcp', {
      method: 'POST',
      headers: {
        ...ACCEPT,
        authorization: `Bearer ${nour}`,
        'mcp-protocol-version': OLDER_PROTOCOL,
        ...(sessionId && { 'mcp-session-id': sessionId }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    });
  const params = { protocolVersion: OLDER_PROTOCOL, capabilities, clientInfo: { name: 'e2e', version: '1.0.0' } };
  const opened = await send('replica-1', { id: 1, method: 'initialize', params });
  await opened.text();
  sessionId = opened.headers.get('mcp-session-id');
  await send('replica-1', { method: 'notifications/initialized' });
  return send;
}

const toolCall = (name: string, args: object = {}) => ({
  id: 2,
  method: 'tools/call',
  params: { name, arguments: args },
});
const elicitIdOf = (message?: RpcMessage) =>
  (message?.result?._meta as { elicitationPending?: { elicitId: string } } | undefined)?.elicitationPending?.elicitId;

/** Signs the caller's person in at `replica`, with a code the caller got at the other one; the browser's cookie. */
async function signIn(replica: Replica): Promise<string> {
  const issued = await callTool(replica === 'replica-1' ? 'replica-2' : 'replica-1', 'inbox_code');
  return worker.signIn(replica, issued.result?.structuredContent?.['code']);
}

/** Answers the question `key` in the inbox at `replica`. */
async function answerInInbox(replica: Replica, cookie: string, key: string, approve: boolean): Promise<number> {
  const inbox = await worker.fetch(replica, '/_frontmcp/questions', { headers: { cookie } });
  const { questions } = (await inbox.json()) as { questions: Array<{ id: string; key: string }> };
  const question = questions.find((listed) => listed.key === key);
  const answered = await worker.fetch(replica, `/_frontmcp/questions/${question?.id}/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: PUBLIC_ORIGIN },
    body: JSON.stringify({ action: 'accept', content: { approve } }),
  });
  return answered.status;
}

describe('elicitation on a Cloudflare Worker (E2E)', () => {
  beforeAll(async () => {
    worker = await ElicitationWorker.start();
    nour = await worker.sign('nour');
  }, BUILD_TIMEOUT_MS);

  afterAll(async () => {
    await worker?.stop();
  });

  it('asks a client on 2026-07-28 in the result of its call, and takes the answer at another isolate', async () => {
    const asked = await callTool('replica-1', 'confirm');
    const [questionId] = Object.keys(asked.result?.inputRequests ?? {});

    const answered = await callTool(
      'replica-2',
      'confirm',
      {},
      {
        inputResponses: { [questionId]: { action: 'accept', content: { approve: true } } },
        requestState: asked.result?.requestState,
      },
    );

    expect(asked.result?.resultType).toBe('input_required');
    expect(answered.result?.structuredContent).toEqual({ status: 'accept', approved: true });
  });

  it('asks a client on 2025-06-18 on the stream of its call, and takes the answer that reaches another isolate', async () => {
    const send = await openSession({ elicitation: {} });
    const next = messagesOf(await send('replica-1', toolCall('confirm')));
    const question = await next();

    const answer = { id: question?.id, result: { action: 'accept', content: { approve: true } } };
    const received = await send('replica-2', answer);

    expect(question).toMatchObject({ method: 'elicitation/create', params: { message: 'Go on?' } });
    expect(received.status).toBe(202);
    expect((await next())?.result?.structuredContent).toEqual({ status: 'accept', approved: true });
  });

  it('takes sendElicitationResult of a client without elicitation in its session, at another isolate', async () => {
    const send = await openSession({});
    const told = await messagesOf(await send('replica-1', toolCall('confirm')))();
    const answer = { elicitId: elicitIdOf(told), action: 'accept', content: { approve: true } };

    const answered = await messagesOf(await send('replica-2', toolCall('sendElicitationResult', answer)))();

    expect(answer.elicitId).toEqual(expect.any(String));
    expect(answered?.result?.structuredContent).toEqual({ status: 'accept', approved: true });
  });

  it('gives a call that waits the answer its person gives at another isolate, within the wait', async () => {
    const waiting = callTool('replica-1', 'approve_deploy', { version: 'v1', waitMs: 20_000 });
    await new Promise((resolve) => setTimeout(resolve, 1000));

    const status = await answerInInbox('replica-2', await signIn('replica-2'), 'deploy-v1', true);

    expect(status).toBe(200);
    expect((await waiting).result?.structuredContent).toEqual({ status: 'accept', approved: true });
  });

  it.each(['cloudflare-d1', 'cloudflare-durable-object'] as const)(
    'keeps a question, its answer and the sign-in in %s over a restart, and gives the answer to one call',
    async (store) => {
      await worker.boot({ store });
      const pending = await callTool('replica-1', 'approve_deploy', { version: 'v2' });
      const cookie = await signIn('replica-1');
      await worker.boot({ store });
      const status = await answerInInbox('replica-2', cookie, 'deploy-v2', false);
      await worker.boot({ store });

      const taken = await callTool('replica-1', 'approve_deploy', { version: 'v2' });
      const again = await callTool('replica-2', 'approve_deploy', { version: 'v2' });

      expect(pending.result?._meta).toMatchObject({ code: 'QUESTION_PENDING' });
      expect(status).toBe(200);
      expect(taken.result?.structuredContent).toEqual({ status: 'accept', approved: false });
      expect(again.result?._meta).toMatchObject({ code: 'QUESTION_PENDING' });
    },
  );

  it('keeps the question of a call whose request ended while it waited, for the next call', async () => {
    await worker.boot();
    const leaving = new AbortController();
    const waiting = callTool('replica-1', 'approve_deploy', { version: 'v3', waitMs: 60_000 }, {}, leaving.signal);
    const left = waiting.catch(() => 'left');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    leaving.abort();

    const status = await answerInInbox('replica-2', await signIn('replica-2'), 'deploy-v3', true);
    const taken = await callTool('replica-2', 'approve_deploy', { version: 'v3' });

    expect(await left).toBe('left');
    expect(status).toBe(200);
    expect(taken.result?.structuredContent).toEqual({ status: 'accept', approved: true });
  });

  it('gives an open inbox page the current questions, and tells it when to come back', async () => {
    await callTool('replica-1', 'approve_deploy', { version: 'v4' });
    const cookie = await signIn('replica-2');

    const page = await worker.fetch('replica-2', '/_frontmcp/inbox', { headers: { cookie } });
    const events = await worker.fetch('replica-2', '/_frontmcp/questions/events', {
      headers: { cookie, accept: 'text/event-stream' },
    });

    expect([page.status, events.status]).toEqual([200, 200]);
    expect(events.headers.get('content-type')).toContain('text/event-stream');
    expect(await events.text()).toMatch(/^retry: 3000\ndata: .*"key":"deploy-v4"/);
  });

  it('opens the inbox with a code made in a session, once, and never prints a code or a token', async () => {
    const send = await openSession({ elicitation: {} });
    const issued = await messagesOf(await send('replica-1', toolCall('inbox_code')))();
    const code = issued?.result?.structuredContent?.['code'];

    const cookie = await worker.signIn('replica-2', code);
    const inbox = await worker.fetch('replica-1', '/_frontmcp/questions', { headers: { cookie } });

    expect(inbox.status).toBe(200);
    await expect(worker.signIn('replica-1', code)).rejects.toThrow('sign-in answered 401');
    expect(worker.log).not.toContain(String(code));
    expect(worker.log).not.toContain('people sign-in token: ');
    expect(worker.log).toContain('The people sign-in token is not printed');
  });

  it('does not start in production without a secret for its store, and names both', async () => {
    await worker.boot({ hasSecret: false });
    const refused = await worker.fetch('replica-1', '/mcp', { method: 'POST', headers: ACCEPT, body: '{}' });
    const { log } = worker;
    await worker.boot();

    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect(log).toMatch(/the cloudflare-d1 store needs a secret in production.*MCP_SESSION_SECRET/);
    expect((await callTool('replica-1', 'confirm')).result?.resultType).toBe('input_required');
  });

  it('does not start without the binding of its store, names it, and starts once it is there', async () => {
    await worker.boot({ hasDatabase: false });
    const refused = await worker.fetch('replica-1', '/mcp', { method: 'POST', headers: ACCEPT, body: '{}' });
    const { log } = worker;
    await worker.boot();

    expect(refused.status).toBeGreaterThanOrEqual(500);
    expect(log).toContain('the cloudflare-d1 store cannot be opened');
    expect(log).toContain('FRONTMCP_DB');
    expect((await callTool('replica-1', 'confirm')).result?.resultType).toBe('input_required');
  });
});
