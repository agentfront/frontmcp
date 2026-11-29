/**
 * E2E: a tool's question to the person (`this.elicit()`) over streamable HTTP, as a shared server's sessions speak it:
 * the client's answer is a JSON-RPC response, which answers the question only under the id the question was sent with.
 * The test speaks to the shared server itself, with its token, so it can answer under ids no client harness sends.
 */
import * as http from 'node:http';

import { deriveSharedServerKeys } from '@frontmcp/auth';

import { serverPidOf, SharedSessions, type ServerRecord } from './helpers/shared-sessions';

interface Frame {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  result?: Record<string, unknown>;
}

/** POST a JSON-RPC frame to the shared server on loopback, and read the whole answer. */
function post(record: ServerRecord, headers: Record<string, string>, body: unknown) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const sent = http.request(
      {
        host: '127.0.0.1',
        port: record.port,
        path: record.path,
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      },
      (response) => {
        let text = '';
        response.on('data', (chunk: Buffer) => (text += chunk.toString()));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }));
      },
    );
    sent.on('error', reject);
    sent.end(JSON.stringify(body));
  });
}

describe("a tool's question on a shared server", () => {
  let shared: SharedSessions;
  let record: ServerRecord;
  let headers: Record<string, string>;
  const calls: http.ClientRequest[] = [];

  beforeAll(async () => {
    shared = new SharedSessions();
    await serverPidOf(shared.start('http', { SHARED_QUESTIONS: '1' }));
    record = shared.readRecord();
    const credential = { authorization: `Bearer ${deriveSharedServerKeys(record.secret).token}` };
    const opened = await post(record, credential, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: { elicitation: { form: {} } },
        clientInfo: { name: 'questions-e2e', version: '1.0.0' },
      },
    });
    expect(opened.status).toBe(200);
    headers = { ...credential, 'mcp-session-id': String(opened.headers['mcp-session-id']) };
    await post(record, headers, { jsonrpc: '2.0', method: 'notifications/initialized' });
  }, 240_000);

  afterAll(async () => {
    for (const call of calls) call.destroy();
    await shared.cleanup();
  });

  /** Call the tool; resolves with its question, and the result of the call once the question is answered. */
  function ask(callId: number): Promise<{ question: Frame; result: Promise<Record<string, unknown>> }> {
    return new Promise((resolve, reject) => {
      const frames: Frame[] = [];
      const waiters: Array<() => void> = [];
      const next = (match: (frame: Frame) => boolean): Promise<Frame> =>
        new Promise((found) => {
          const look = (): void => {
            const frame = frames.find(match);
            if (frame) found(frame);
            else waiters.push(look);
          };
          look();
        });
      const call = http.request(
        {
          host: '127.0.0.1',
          port: record.port,
          path: record.path,
          method: 'POST',
          agent: false,
          headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        },
        (response) => {
          let pending = '';
          response.on('data', (chunk: Buffer) => {
            pending += chunk.toString();
            const events = pending.split('\n\n');
            pending = events.pop() ?? '';
            for (const event of events) {
              const data = event
                .split('\n')
                .find((line) => line.startsWith('data:'))
                ?.slice(5)
                .trim();
              if (data?.startsWith('{')) frames.push(JSON.parse(data) as Frame);
            }
            for (const waiter of waiters.splice(0)) waiter();
          });
          void next((frame) => frame.method === 'elicitation/create').then((question) =>
            resolve({
              question,
              result: next((frame) => frame.id === callId && frame.method === undefined).then((answer) => {
                const content = (answer.result?.['content'] as Array<{ text: string }> | undefined)?.[0]?.text;
                return (answer.result?.['structuredContent'] ?? JSON.parse(content ?? '{}')) as Record<string, unknown>;
              }),
            }),
          );
        },
      );
      calls.push(call);
      call.on('error', reject);
      call.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: callId,
          method: 'tools/call',
          params: { name: 'delete_branch', arguments: {} },
        }),
      );
    });
  }

  const answer = (id: Frame['id'], result: Record<string, unknown>) => {
    const frame = id === undefined ? { jsonrpc: '2.0', result } : { jsonrpc: '2.0', id, result };
    return post(record, headers, frame);
  };

  it('takes the answer sent under the id of the question', async () => {
    const { question, result } = await ask(2);

    await answer(question.id, { action: 'accept', content: { confirmed: true } });

    expect(await result).toEqual({ status: 'accept', confirmed: true });
  });

  it.each([
    ['another id', (id: Frame['id']) => Number(id) + 1000],
    ['an id the server never sent', () => 'a-request-of-another-server'],
    ['no id', () => undefined],
  ])('leaves the question open for an answer under %s', async (_, idOf) => {
    const { question, result } = await ask(3);

    await answer(idOf(question.id), { action: 'accept', content: { confirmed: true } });
    await answer(question.id, { action: 'decline' });

    expect(await result).toEqual({ status: 'decline', confirmed: null });
  });
});
