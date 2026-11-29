/**
 * A tool's question to the person (`this.elicit()`) over streamable HTTP, as a shared server's sessions speak it: the
 * client's answer is a JSON-RPC response, which answers the question only under the id the question was sent with.
 */
import 'reflect-metadata';

import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { deriveSharedServerKeys } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';

import { post } from '../../__test-utils__/helpers/shared-session-client';
import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput, type FrontMcpConfigType } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { readServerRecord, sharedServerFiles, type SharedServerRecord } from '../shared-files';
import { serveShared, type SharedServerHandle } from '../shared-serve';
import { parseSharedServerOptions } from '../shared-server.options';

interface Frame {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  result?: Record<string, unknown>;
}

@Tool({ name: 'delete_branch', inputSchema: {} })
class DeleteBranchTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Delete the branch?', z.object({ confirmed: z.boolean() }));
    return { status: answer.status, confirmed: answer.content?.confirmed ?? null };
  }
}

@App({ id: 'repo', name: 'Repo', tools: [DeleteBranchTool] })
class RepoApp {}

const config = {
  info: { name: 'questions-spec', version: '1.0.0' },
  apps: [RepoApp],
  logging: { level: LogLevel.Off, enableConsole: false },
  elicitation: { enabled: true },
} as FrontMcpConfigInput;

const posixOnly = process.platform === 'win32' ? describe.skip : describe;

jest.setTimeout(30_000);

posixOnly("a tool's question on a shared server", () => {
  let home: string;
  let previousHome: string | undefined;
  let server: SharedServerHandle;
  let record: SharedServerRecord;
  let headers: Record<string, string>;
  const calls: http.ClientRequest[] = [];

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-questions-'));
    previousHome = process.env['FRONTMCP_HOME'];
    process.env['FRONTMCP_HOME'] = home;
    jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    server = await serveShared({
      config,
      options: parseSharedServerOptions({ key: 'spec', transport: 'http', idleTimeoutMs: false, checkout: false }),
      create: (parsed: FrontMcpConfigType) => new FrontMcpInstance(parsed),
      exit: jest.fn(),
    });
    record = (await readServerRecord(sharedServerFiles('spec'))) as SharedServerRecord;
    const credential = { authorization: `Bearer ${deriveSharedServerKeys(record.secret).token}` };
    const initialize = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: { elicitation: { form: {} } },
        clientInfo: { name: 'questions-spec', version: '1.0.0' },
      },
    };
    const opened = await post(record, record.path, credential, initialize);
    headers = { ...credential, 'mcp-session-id': String(opened.headers['mcp-session-id']) };
    await post(record, record.path, headers, { jsonrpc: '2.0', method: 'notifications/initialized' });
  });

  afterAll(async () => {
    for (const call of calls) call.destroy();
    await server.close();
    jest.restoreAllMocks();
    if (previousHome === undefined) delete process.env['FRONTMCP_HOME'];
    else process.env['FRONTMCP_HOME'] = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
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
    return post(record, record.path, headers, frame);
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
