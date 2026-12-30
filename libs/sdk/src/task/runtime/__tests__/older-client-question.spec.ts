/**
 * A task on Node.js whose tool asks a client of protocol 2025-11-25 for input. The client takes no `elicitation/create`,
 * so the question is the result of the task, and `sendElicitationResult` answers it.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { RawSessionClient } from '../../../__test-utils__/helpers/raw-session-client';
import { App, LogLevel, Tool, ToolContext } from '../../../common';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { type Scope } from '../../../scope/scope.instance';
import { createInMemoryServer, type InMemoryServerResult } from '../../../transport/in-memory-server';

// The first case starts a server whose code is not compiled yet
jest.setTimeout(30_000);

const booked: string[] = [];

@Tool({ name: 'book', inputSchema: { room: z.string() }, execution: { taskSupport: 'optional' } })
class BookTool extends ToolContext {
  async execute({ room }: { room: string }) {
    const answer = await this.elicit(`Book ${room}?`, z.object({ nights: z.number() }));
    booked.push(`${room} for ${(answer.content as { nights: number }).nights}`);
    return { booked: booked.at(-1) };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [BookTool] })
class DeskApp {}

let instance: FrontMcpInstance;
let server: InMemoryServerResult;
let client: RawSessionClient;

beforeEach(async () => {
  booked.length = 0;
  instance = await FrontMcpInstance.createForGraph({
    info: { name: 'desk', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    tasks: { enabled: true },
    elicitation: { enabled: true },
  });
  const authInfo = { user: { iss: 'https://idp.example.com', sub: 'ada' } };
  server = await createInMemoryServer(instance.getScopes()[0] as Scope, { sessionId: 'desk-session', authInfo });
  client = new RawSessionClient(server.clientTransport);
  await client.initialize('2025-11-25');
});

afterEach(async () => {
  await server.close();
  await instance.shutdown();
});

it('answers the question as the result of the task, and the answer completes the call', async () => {
  const started = await client.request('tools/call', { name: 'book', arguments: { room: 'Cedar' }, task: {} });
  const { taskId } = started.result?.['task'] as { taskId: string };

  const { result: question } = await client.request('tasks/result', { taskId });

  expect(question?.['isError']).toBeFalsy();
  const { elicitationPending } = question?.['_meta'] as { elicitationPending: { elicitId: string; message: string } };
  expect(elicitationPending.message).toBe('Book Cedar?');
  expect(booked).toEqual([]);

  const answer = { elicitId: elicitationPending.elicitId, action: 'accept', content: { nights: 2 } };
  const { result: done } = await client.request('tools/call', { name: 'sendElicitationResult', arguments: answer });

  expect(done?.['isError']).toBeFalsy();
  expect(booked).toEqual(['Cedar for 2']);
});
