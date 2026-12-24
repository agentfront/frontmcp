/**
 * What a tool that another tool or an agent calls asks the client (protocol 2026-07-28): each question is keyed under
 * the call it belongs to, apart from the questions of the caller, and its answer is for the call that asked, whatever
 * calls a later run makes.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { Agent, AgentContext, App, Tool, ToolContext, type AgentPrompt } from '../../../common';

const CLIENT = { elicitation: { form: {} }, sampling: {}, roots: {} };

/** The steps the person let go on. */
let confirmed: string[] = [];

/** Asks to confirm a step, and for its name in the client's words. */
@Tool({ name: 'confirm', inputSchema: { step: z.string(), run: z.number().optional() } })
class ConfirmTool extends ToolContext {
  async execute({ step }: { step: string }) {
    const { status } = await this.elicit(`Go on with ${step}?`, z.object({}));
    confirmed.push(step);
    const { content } = await this.sample({
      messages: [{ role: 'user', content: { type: 'text', text: `Name ${step}` } }],
      maxTokens: 9,
    });
    return { step, status, title: (content as { text?: string }).text };
  }
}

@Tool({ name: 'release', inputSchema: {} })
class ReleaseTool extends ToolContext {
  async execute() {
    const { status } = await this.elicit('Start the release?', z.object({}));
    const steps = await Promise.all(['build', 'publish'].map((step) => this.callTool('confirm', { step })));
    return { status, steps: steps.map((result) => result.structuredContent) };
  }
}

let runs = 0;

/** Tells the tool it calls which run it is in. */
@Tool({ name: 'log-release', inputSchema: {} })
class LogReleaseTool extends ToolContext {
  async execute() {
    const run = ++runs;
    for (const step of ['build', 'publish']) await this.callTool('confirm', { step, run });
    return { steps: 2 };
  }
}

/** Lets an agent work, whose model calls a tool that asks, then asks itself: both questions go out together. */
@Tool({ name: 'delegate', inputSchema: {} })
class DelegateTool extends ToolContext {
  async execute() {
    await this.callTool('invoke_reviewer', {});
    const { status } = await this.elicit('Send the review?', z.object({}));
    return { status };
  }
}

/** A model that makes one call, then answers. */
const adapter = {
  completion: async (prompt: AgentPrompt) => {
    const last = prompt.messages[prompt.messages.length - 1];
    if (last?.role === 'tool') return { content: 'done', finishReason: 'stop' as const };
    return {
      content: null,
      finishReason: 'tool_calls' as const,
      toolCalls: [{ id: 'call-1', name: 'confirm', arguments: { step: 'review' } }],
    };
  },
};

@Agent({
  name: 'reviewer',
  inputSchema: {},
  llm: { adapter },
  tools: [ConfirmTool],
})
class ReviewerAgent extends AgentContext {}

@App({
  id: 'release',
  name: 'Release',
  tools: [ConfirmTool, ReleaseTool, LogReleaseTool, DelegateTool],
  agents: [ReviewerAgent],
})
class ReleaseApp {}

interface Asked {
  resultType?: string;
  requestState?: string;
  inputRequests?: Record<string, { params: { message?: string; messages?: Array<{ content: { text: string } }> } }>;
  structuredContent?: unknown;
}

describe('the questions of tools called by a tool or an agent', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'nested-call-input', version: '1.0.0' },
      apps: [ReleaseApp],
      auth: { mode: 'public' },
      elicitation: { enabled: true },
    });
  });

  beforeEach(() => {
    confirmed = [];
    runs = 0;
  });

  /** Calls the tool, answers each question with its own text, and gives the questions of each round, by key. */
  async function converse(name: string, args: Record<string, unknown> = {}) {
    const rounds: Array<Record<string, string | undefined>> = [];
    let params: Record<string, unknown> = { name, arguments: args };
    for (;;) {
      const { message } = await rpc20260728(server.handler, 'tools/call', params, { capabilities: CLIENT });
      const result = message.result as Asked;
      if (result?.resultType !== 'input_required' || rounds.length > 9) return { rounds, result };
      const requests = Object.entries(result.inputRequests ?? {});
      rounds.push(
        Object.fromEntries(
          requests.map(([key, { params: asked }]) => [key, asked.message ?? asked.messages?.[0]?.content.text]),
        ),
      );
      const answers = requests.map(([key, { params: asked }]) => {
        if (asked.message !== undefined) return [key, { action: 'accept', content: {} }];
        const text = `${asked.messages?.[0]?.content.text}!`;
        return [key, { role: 'assistant', model: 'spec', content: { type: 'text', text } }];
      });
      params = { ...params, requestState: result.requestState, inputResponses: Object.fromEntries(answers) };
    }
  }

  it('has a key under each call of this.callTool(), and the caller its own', async () => {
    const { rounds, result } = await converse('release');

    expect(rounds).toEqual([
      { 'elicitation-1': 'Start the release?' },
      {
        'tool:confirm:1/elicitation-1': 'Go on with build?',
        'tool:confirm:2/elicitation-1': 'Go on with publish?',
      },
      { 'tool:confirm:1/sampling-1': 'Name build', 'tool:confirm:2/sampling-1': 'Name publish' },
    ]);
    expect(result.structuredContent).toEqual({
      status: 'accept',
      steps: [
        { step: 'build', status: 'accept', title: 'Name build!' },
        { step: 'publish', status: 'accept', title: 'Name publish!' },
      ],
    });
  });

  it("has a key under each call an agent's model makes", async () => {
    const { rounds, result } = await converse('delegate');

    expect(rounds).toHaveLength(1);
    const [own, called, ...others] = Object.entries(rounds[0] ?? {}).sort(([one], [other]) => (one < other ? -1 : 1));
    expect(own).toEqual(['elicitation-1', 'Send the review?']);
    expect(called?.[1]).toBe('Go on with review?');
    expect(called?.[0]).toMatch(/^tool:invoke_reviewer:1\/tool:[^/]*confirm:1\/elicitation-1$/);
    expect(others).toEqual([]);
    expect(result.structuredContent).toEqual({ status: 'accept' });
    expect(confirmed).toEqual(['review']);
  });

  const questionsOf = (rounds: Array<Record<string, string | undefined>>) =>
    rounds.flatMap((round) => Object.values(round));

  it('asks each question of a call once whose arguments change on each run', async () => {
    const { rounds, result } = await converse('log-release');

    expect(questionsOf(rounds)).toEqual(['Go on with build?', 'Name build', 'Go on with publish?', 'Name publish']);
    expect(result.structuredContent).toEqual({ steps: 2 });
  });
});
