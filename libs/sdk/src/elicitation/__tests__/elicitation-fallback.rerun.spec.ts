import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { createTestFetchServer } from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { Agent, AgentContext, App, LogLevel, Tool, ToolContext } from '../../common';
import { type DirectAuthContext, type DirectMcpServer } from '../../direct';
import { ToolError } from '../../errors';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { StorageElicitationStore } from '../store/storage-elicitation.store';

/**
 * The elicitation fallback (`sendElicitationResult`, for clients without native elicitation) must
 * either ask a caller it can hold to the answer, or refuse up front; and once its owner answers, it
 * must finish the call the owner made.
 *
 * - An anonymous caller on the stateless web transport was asked the question (the server made up a
 *   session for its request and took it for a verified one), then its answer was refused with
 *   `ELICITATION_NOT_OWNED`, since its next request got another session.
 * - The re-run handed the tool the request context object as its call context, so the tool lost
 *   its auth info: `this.auth` failed with "Cannot read properties of undefined (reading 'extra')".
 * - An agent that asked was re-run by its agent name, not by the `invoke_<agent>` tool the caller
 *   called: `Tool "triage" not found`.
 *
 * Each question of the re-run gets the answer the person gave to it, so a tool may ask several. A call whose question
 * is another one on every run ends after a few of them.
 */

@Tool({ name: 'close_ticket', inputSchema: { id: z.string() } })
class CloseTicketTool extends ToolContext {
  async execute(input: { id: string }) {
    const answer = await this.elicit(`Close ticket ${input.id}?`, z.object({ confirm: z.boolean() }));
    return { closed: answer.status === 'accept' && answer.content?.confirm === true, by: this.auth.user.sub };
  }
}

const FAILURES = ['refused', 'broken'] as const;

/** Fails in the same way whether it asks first or not. */
@Tool({ name: 'archive_ticket', inputSchema: { ask: z.boolean(), failure: z.enum(FAILURES) } })
class ArchiveTicketTool extends ToolContext {
  async execute({ ask, failure }: { ask: boolean; failure: (typeof FAILURES)[number] }): Promise<string> {
    if (ask) await this.elicit('Archive the ticket?', z.object({ confirm: z.boolean() }));
    if (failure === 'refused') throw new ToolError('The ticket is still open.', { code: 'TICKET_OPEN' });
    throw new Error('disk full');
  }
}

@Agent({
  name: 'triage',
  inputSchema: { ticketId: z.string() },
  llm: {
    adapter: {
      async completion() {
        return { content: 'High', finishReason: 'stop' };
      },
    },
  },
})
class TriageAgent extends AgentContext {
  override async execute(input: { ticketId: string }) {
    const answer = await this.elicit(`Set ${input.ticketId} to high priority?`, z.object({ confirm: z.boolean() }));
    return { escalated: answer.status === 'accept' && answer.content?.confirm === true };
  }
}

/** Its second question names the answer to the first, and takes another form. */
@Tool({ name: 'welcome', inputSchema: {} })
class WelcomeTool extends ToolContext {
  async execute() {
    const first = await this.elicit('Enter your name', z.object({ name: z.string() }));
    const second = await this.elicit(
      `Hi ${first.content?.name}! Choose your color`,
      z.object({ color: z.enum(['red', 'green']) }),
    );
    return { name: first.content?.name, color: second.content?.color };
  }
}

/** Asks one question until it is declined. */
@Tool({ name: 'collect_tags', inputSchema: {} })
class CollectTagsTool extends ToolContext {
  async execute() {
    const tags: string[] = [];
    for (;;) {
      const { status, content } = await this.elicit('Add a tag?', z.object({ tag: z.string() }));
      if (status !== 'accept' || !content) return { tags };
      tags.push(content.tag);
    }
  }
}

let runs = 0;

/** Its question is another one on every run. */
@Tool({ name: 'book_delivery', inputSchema: {} })
class BookDeliveryTool extends ToolContext {
  async execute() {
    runs += 1;
    const answer = await this.elicit(`Deliver now (${runs})?`, z.object({ ok: z.boolean() }));
    return { status: answer.status };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [CloseTicketTool, ArchiveTicketTool, WelcomeTool, CollectTagsTool, BookDeliveryTool],
  agents: [TriageAgent],
})
class DeskApp {}

const config = {
  info: { name: 'elicitation-fallback-rerun', version: '1.0.0' },
  apps: [DeskApp],
  elicitation: { enabled: true },
  logging: { level: LogLevel.Off },
};

interface ToolResultShape {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
  _meta?: { code?: string; errorId?: string; elicitationPending?: { elicitId: string } };
}

async function callTool(
  server: DirectMcpServer,
  name: string,
  args: Record<string, unknown>,
  authContext: DirectAuthContext,
): Promise<ToolResultShape | string> {
  try {
    return (await server.callTool(name, args, { authContext })) as ToolResultShape;
  } catch (error) {
    return `${(error as Error).constructor.name}: ${(error as Error).message}`;
  }
}

async function askAndAnswer(server: DirectMcpServer, name: string, args: Record<string, unknown>) {
  const nour: DirectAuthContext = { user: { sub: 'nour' } };
  const asked = await callTool(server, name, args, nour);
  const elicitId = typeof asked === 'string' ? undefined : asked._meta?.elicitationPending?.elicitId;
  if (!elicitId) throw new Error(`${name} did not ask: ${JSON.stringify(asked)}`);
  return callTool(server, 'sendElicitationResult', { elicitId, action: 'accept', content: { confirm: true } }, nour);
}

describe('the elicitation fallback, answered by its owner through createDirect()', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    server = await FrontMcpInstance.createDirect(config);
  });

  afterEach(async () => {
    await server.dispose();
  });

  it('re-runs the tool with the owner’s auth', async () => {
    const answered = await askAndAnswer(server, 'close_ticket', { id: 'T-1' });

    expect(answered).toMatchObject({ structuredContent: { closed: true, by: 'nour' } });
  });

  it('keeps the question open when the answer could not be stored', async () => {
    const setResolvedResult = jest.spyOn(StorageElicitationStore.prototype, 'setResolvedResult');
    setResolvedResult.mockRejectedValueOnce(new Error('store down'));
    const nour: DirectAuthContext = { user: { sub: 'nour' } };
    const asked = (await callTool(server, 'close_ticket', { id: 'T-1' }, nour)) as ToolResultShape;
    const answer = {
      elicitId: asked._meta?.elicitationPending?.elicitId,
      action: 'accept',
      content: { confirm: true },
    };

    const failed = await callTool(server, 'sendElicitationResult', answer, nour);
    const answered = await callTool(server, 'sendElicitationResult', answer, nour);
    setResolvedResult.mockRestore();

    expect(failed).not.toMatchObject({ structuredContent: { closed: true } });
    expect(answered).toMatchObject({ structuredContent: { closed: true, by: 'nour' } });
  });

  it('deletes the answer also when the result could not be published', async () => {
    const publish = jest.spyOn(StorageElicitationStore.prototype, 'publishFallbackResult');
    publish.mockRejectedValue(new Error('store down'));
    const deleteResolvedResult = jest.spyOn(StorageElicitationStore.prototype, 'deleteResolvedResult');

    await askAndAnswer(server, 'close_ticket', { id: 'T-1' });
    const deleted = deleteResolvedResult.mock.calls.length;
    publish.mockRestore();
    deleteResolvedResult.mockRestore();

    expect(deleted).toBe(1);
  });

  it('re-runs the agent that asked, through the tool the caller called', async () => {
    const answered = await askAndAnswer(server, 'invoke_triage', { ticketId: 'T-1' });

    expect(answered).toMatchObject({ structuredContent: { escalated: true } });
  });
});

describe('the elicitation fallback of a tool that fails after the answer', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    server = await FrontMcpInstance.createDirect(config);
  });

  afterEach(async () => {
    await server.dispose();
  });

  it.each([
    ['refused', 'TICKET_OPEN'],
    ['broken', 'TOOL_EXECUTION_ERROR'],
  ] as const)('answers a %s call as the tool answers one that asks nothing', async (failure, code) => {
    const nour: DirectAuthContext = { user: { sub: 'nour' } };
    const inline = await callTool(server, 'archive_ticket', { ask: false, failure }, nour);
    const answered = await askAndAnswer(server, 'archive_ticket', { ask: true, failure });

    expect(answered).toEqual({
      ...(inline as ToolResultShape),
      _meta: expect.objectContaining({ code, errorId: expect.any(String) }),
    });
  });
});

describe('the elicitation fallback of a tool that asks more than once', () => {
  let server: DirectMcpServer;

  beforeEach(async () => {
    server = await FrontMcpInstance.createDirect(config);
  });

  afterEach(async () => {
    await server.dispose();
  });

  /** Calls a tool and gives one reply to each question that follows: the last answer. */
  async function answerAll(name: string, replies: Array<Record<string, unknown>>) {
    const nour: DirectAuthContext = { user: { sub: 'nour' } };
    let answer = await callTool(server, name, {}, nour);
    for (const reply of replies) {
      const elicitId = typeof answer === 'string' ? undefined : answer._meta?.elicitationPending?.elicitId;
      if (!elicitId) throw new Error(`${name} did not ask: ${JSON.stringify(answer)}`);
      answer = await callTool(server, 'sendElicitationResult', { elicitId, ...reply }, nour);
    }
    return answer;
  }

  it('gives each question its own answer', async () => {
    const answered = await answerAll('welcome', [
      { action: 'accept', content: { name: 'Noa' } },
      { action: 'accept', content: { color: 'red' } },
    ]);

    expect(answered).toMatchObject({ structuredContent: { name: 'Noa', color: 'red' } });
  });

  it('gives a question asked several times its answers in the order they came', async () => {
    const answered = await answerAll('collect_tags', [
      { action: 'accept', content: { tag: 'urgent' } },
      { action: 'accept', content: { tag: 'billing' } },
      { action: 'decline' },
    ]);

    expect(answered).toMatchObject({ structuredContent: { tags: ['urgent', 'billing'] } });
  });

  it('asks a question that changes on every run again a few times, then ends the call', async () => {
    const yes = { action: 'accept', content: { ok: true } };

    expect(await answerAll('book_delivery', Array(5).fill(yes))).toHaveProperty('_meta.elicitationPending');
    expect(JSON.stringify(await answerAll('book_delivery', Array(6).fill(yes)))).toContain(
      '\\"book_delivery\\" asks another question each time it runs',
    );
  });
});

describe('the elicitation fallback for an anonymous caller on the stateless web transport', () => {
  it('is refused up front instead of asking a question whose answer would be refused', async () => {
    const server = await createTestFetchServer(config);

    const response = await server.handler(
      new Request('http://localhost/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'close_ticket', arguments: { id: 'T-1' } },
        }),
      }),
    );
    const body = await response.text();

    expect(body).not.toContain('elicitationPending');
    expect(body).toContain('does not support elicitation');
  });
});
