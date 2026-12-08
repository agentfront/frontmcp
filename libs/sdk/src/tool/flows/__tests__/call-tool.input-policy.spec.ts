import 'reflect-metadata';

import { toStandardJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import {
  App,
  LogLevel,
  LogTransport,
  LogTransportInterface,
  Tool,
  ToolContext,
  type InputPolicy,
  type LogRecord,
} from '../../../common';
import { findUndeclaredArguments } from '../../undeclared-arguments';

jest.mock('../../undeclared-arguments', () => {
  const actual = jest.requireActual('../../undeclared-arguments');
  return { ...actual, findUndeclaredArguments: jest.fn(actual.findUndeclaredArguments) };
});

const inputWarnings: string[] = [];

@LogTransport({ name: 'InputPolicyCapture', description: 'Keeps warnings for assertions' })
class WarningCapture extends LogTransportInterface {
  log(record: LogRecord): void {
    if (record.level === LogLevel.Warn) inputWarnings.push(String(record.message));
  }
}

@Tool({ name: 'agent_wait', inputSchema: { timeoutSec: z.number().default(45) }, outputSchema: 'string' })
class AgentWaitTool extends ToolContext {
  async execute(input: { timeoutSec: number }) {
    return `waited ${input.timeoutSec}s`;
  }
}

@Tool({
  name: 'lenient_wait',
  inputSchema: { timeoutSec: z.number().default(45) },
  outputSchema: 'string',
  input: { undeclaredKeys: 'strip' },
})
class LenientWaitTool extends ToolContext {
  async execute(input: { timeoutSec: number }) {
    return `waited ${input.timeoutSec}s`;
  }
}

const cachedAnswer = Object.freeze({ content: Object.freeze([Object.freeze({ type: 'text', text: 'cached' })]) });

@Tool({ name: 'cached_wait', inputSchema: { timeoutSec: z.number().default(45) } })
class CachedWaitTool extends ToolContext {
  async execute(_input: { timeoutSec: number }) {
    return cachedAnswer as unknown as Record<string, unknown>;
  }
}

@Tool({
  name: 'scheduled_wait',
  inputSchema: { wait: z.object({ timeoutSec: z.number().default(45) }).default({ timeoutSec: 45 }) },
  outputSchema: 'string',
})
class ScheduledWaitTool extends ToolContext {
  async execute(input: { wait: { timeoutSec: number } }) {
    return `waited ${input.wait.timeoutSec}s`;
  }
}

@Tool({
  name: 'search_text',
  inputSchema: toStandardJsonSchema(
    v.object({
      query: v.pipe(
        v.object({ text: v.string() }),
        v.transform(({ text }) => text),
      ),
    }),
  ),
  outputSchema: 'string',
})
class SearchTextTool extends ToolContext {
  async execute(input: { query: string }) {
    return `searched ${input.query}`;
  }
}

@App({
  id: 'agents',
  name: 'Agents',
  tools: [AgentWaitTool, LenientWaitTool, CachedWaitTool, ScheduledWaitTool, SearchTextTool],
})
class AgentsApp {}

@Tool({ name: 'strict_wait', inputSchema: { timeoutSec: z.number().default(45) }, outputSchema: 'string' })
class StrictWaitTool extends ToolContext {
  async execute(input: { timeoutSec: number }) {
    return `waited ${input.timeoutSec}s`;
  }
}

@App({ id: 'strict', name: 'Strict', tools: [StrictWaitTool], input: { undeclaredKeys: 'fail' } })
class StrictApp {}

describe('tools/call input.undeclaredKeys', () => {
  const originalNodeEnv = process.env['NODE_ENV'];

  afterEach(() => {
    process.env['NODE_ENV'] = originalNodeEnv;
    inputWarnings.length = 0;
  });

  function startServer(input?: InputPolicy): Promise<TestFetchServer> {
    return createTestFetchServer({
      info: { name: 'input-policy', version: '1.0.0' },
      apps: [AgentsApp, StrictApp],
      logging: { level: LogLevel.Warn, enableConsole: false, transports: [WarningCapture] },
      ...(input && { input }),
    });
  }

  async function callWait(server: TestFetchServer, name: string, args: object = { timeoutMs: '1800000' }) {
    const { message } = await rpc20260728(server.handler, 'tools/call', { name, arguments: args });
    const result = message.result ?? {};
    const texts = ((result['content'] ?? []) as Array<{ text?: string }>).map((block) => block.text);
    return { isError: result['isError'] === true, texts, wire: JSON.stringify(message) };
  }

  it('runs the call by default and tells the model and the log, in development and outside it alike', async () => {
    for (const nodeEnv of ['production', 'development']) {
      process.env['NODE_ENV'] = nodeEnv;
      inputWarnings.length = 0;
      const server = await startServer();

      const answer = await callWait(server, 'agent_wait');

      expect(answer.isError).toBe(false);
      expect(answer.texts).toEqual([
        'waited 45s',
        "These arguments are not declared and were ignored: 'timeoutMs' (did you mean 'timeoutSec'?).",
      ]);
      expect(answer.wire).not.toContain('INVALID_INPUT');
      expect(inputWarnings.filter((line) => line.includes('agent_wait'))).toHaveLength(1);
    }
  });

  it("drops an undeclared argument without a word under 'strip'", async () => {
    const server = await startServer({ undeclaredKeys: 'strip' });

    expect(await callWait(server, 'agent_wait')).toMatchObject({ isError: false, texts: ['waited 45s'] });
    expect(inputWarnings).toEqual([]);
  });

  it("tells the model and the log under 'warn', naming the closest declared key", async () => {
    const server = await startServer({ undeclaredKeys: 'warn' });

    const first = await callWait(server, 'agent_wait');
    await callWait(server, 'agent_wait');

    expect(first.isError).toBe(false);
    expect(first.texts).toEqual([
      'waited 45s',
      "These arguments are not declared and were ignored: 'timeoutMs' (did you mean 'timeoutSec'?).",
    ]);
    const warnings = inputWarnings.filter((line) => line.includes('agent_wait'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('timeoutMs');
  });

  it("logs a long undeclared key once under 'warn', cut to 64 characters as the answer names it", async () => {
    const server = await startServer({ undeclaredKeys: 'warn' });
    const longKey = 'k'.repeat(10_000);

    const first = await callWait(server, 'agent_wait', { [`${longKey}-first`]: 1 });
    await callWait(server, 'agent_wait', { [`${longKey}-second`]: 1 });

    expect(first.texts[1]).toBe(`These arguments are not declared and were ignored: '${'k'.repeat(64)}…'.`);
    const warnings = inputWarnings.filter((line) => line.includes('agent_wait'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`${'k'.repeat(64)}…`);
    expect(warnings[0]).not.toContain('k'.repeat(65));
  });

  it('adds the line to a copy of a CallToolResult the tool returns, which may be cached and frozen', async () => {
    const server = await startServer({ undeclaredKeys: 'warn' });

    const first = await callWait(server, 'cached_wait');
    const second = await callWait(server, 'cached_wait');

    expect(first.isError).toBe(false);
    expect(first.texts).toEqual(['cached', expect.stringContaining("'timeoutMs'")]);
    expect(second.texts).toEqual(first.texts);
    expect(cachedAnswer.content).toHaveLength(1);
  });

  it("refuses the call under 'fail', naming the key and the closest declared one", async () => {
    const server = await startServer({ undeclaredKeys: 'fail' });

    const refused = await callWait(server, 'agent_wait');

    expect(refused.wire).toContain('INVALID_INPUT');
    expect(refused.wire).toContain("Unknown arguments: 'timeoutMs' (did you mean 'timeoutSec'?)");
    expect(refused.wire).not.toContain('waited');
  });

  it('names the closest key declared beside a nested slip, under both policies', async () => {
    const nested = { wait: { timeoutMs: '1800000' } };
    const warned = await callWait(await startServer({ undeclaredKeys: 'warn' }), 'scheduled_wait', nested);
    const refused = await callWait(await startServer({ undeclaredKeys: 'fail' }), 'scheduled_wait', nested);

    expect(warned.texts).toEqual([
      'waited 45s',
      "These arguments are not declared and were ignored: 'wait.timeoutMs' (did you mean 'wait.timeoutSec'?).",
    ]);
    expect(refused.wire).toContain("Unknown arguments: 'wait.timeoutMs' (did you mean 'wait.timeoutSec'?)");
  });

  it("runs a Standard Schema tool whose transform rewrote a declared field under 'fail' and names a dropped key", async () => {
    const server = await startServer({ undeclaredKeys: 'fail' });

    expect(await callWait(server, 'search_text', { query: { text: 'rain' } })).toMatchObject({
      isError: false,
      texts: ['searched rain'],
    });
    const refused = await callWait(server, 'search_text', { query: { text: 'rain' }, limit: 5 });
    expect(refused.wire).toContain("Unknown arguments: 'limit'");
    expect(refused.wire).not.toContain('query.text');
  });

  it("does not compare the arguments under 'strip'", async () => {
    const server = await startServer({ undeclaredKeys: 'strip' });
    jest.mocked(findUndeclaredArguments).mockClear();

    await callWait(server, 'agent_wait');

    expect(findUndeclaredArguments).not.toHaveBeenCalled();
  });

  it("lets a tool's policy override the server's", async () => {
    const server = await startServer({ undeclaredKeys: 'fail' });

    expect(await callWait(server, 'lenient_wait')).toMatchObject({ isError: false, texts: ['waited 45s'] });
  });

  it("lets an app's policy override the server's", async () => {
    const server = await startServer({ undeclaredKeys: 'strip' });

    expect((await callWait(server, 'strict_wait')).wire).toContain('INVALID_INPUT');
  });

  it('refuses an unknown policy at boot', async () => {
    await expect(startServer({ undeclaredKeys: 'drop' } as unknown as InputPolicy)).rejects.toThrow(/undeclaredKeys/);
  });
});
