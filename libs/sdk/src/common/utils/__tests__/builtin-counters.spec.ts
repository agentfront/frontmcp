/**
 * The counters FrontMCP keeps itself on `/metrics`: tool calls by outcome, tool errors by code, with low-cardinality
 * labels only (tool, client platform, outcome, code), and none when `/metrics` is off or `include` leaves them out.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Tool, ToolContext } from '../..';
import { connect } from '../../../direct';
import { ToolError } from '../../../errors';
import { BUILTIN_COUNTERS, builtinCounterEnabled } from '../builtin-counters';

const counted: Array<{ name: string; by: number; attributes: Record<string, string> }> = [];

jest.mock('@frontmcp/observability', () => ({
  createCounter: (name: string) => ({
    inc: (by: number, attributes: Record<string, string>) => counted.push({ name, by, attributes }),
  }),
}));

@Tool({ name: 'lookup', inputSchema: { id: z.string() } })
class LookupTool extends ToolContext {
  async execute({ id }: { id: string }) {
    if (id === 'missing') throw new ToolError(`No order ${id}`, { code: 'ORDER_NOT_FOUND' });
    if (id === 'crash') throw new Error('database password=hunter2 refused');
    return { id };
  }
}

@App({ id: 'orders', name: 'Orders', tools: [LookupTool] })
class OrdersApp {}

const config = (metrics: Record<string, unknown>) => ({
  info: { name: 'builtin-counters', version: '1.0.0' },
  apps: [OrdersApp],
  logging: { level: LogLevel.Off },
  metrics,
});

const countsOf = (name: string) => counted.filter((entry) => entry.name === name).map((entry) => entry.attributes);

describe('built-in tool counters', () => {
  beforeEach(() => {
    counted.length = 0;
  });

  it('counts each client call by tool, client and outcome, and each failure by its code', async () => {
    const client = await connect(config({ enabled: true }), { clientInfo: { name: 'claude-ai', version: '1.0.0' } });
    try {
      await client.callTool('lookup', { id: 'A-1' });
      await client.callTool('lookup', { id: 'missing' }).catch(() => undefined);
      await client.callTool('lookup', { id: 'crash' }).catch(() => undefined);
      await client.callTool('lookup', { id: 7 }).catch(() => undefined);
    } finally {
      await client.close();
    }

    const calls = countsOf(BUILTIN_COUNTERS.toolCalls);
    expect(calls.map((labels) => labels['outcome'])).toEqual(['ok', 'error', 'error', 'error']);
    expect(new Set(calls.map((labels) => labels['tool']))).toEqual(new Set(['orders.lookup']));
    expect(calls.every((labels) => Object.keys(labels).sort().join() === 'client,outcome,tool')).toBe(true);
    expect(countsOf(BUILTIN_COUNTERS.toolErrors)).toEqual([
      { tool: 'orders.lookup', code: 'ORDER_NOT_FOUND' },
      { tool: 'orders.lookup', code: 'TOOL_EXECUTION_ERROR' },
      { tool: 'orders.lookup', code: 'INVALID_INPUT' },
    ]);
    expect(JSON.stringify(counted)).not.toContain('hunter2');
  });

  it('counts nothing when /metrics is off, or include leaves the tools category out', async () => {
    for (const metrics of [{ enabled: false }, { enabled: true, include: ['http'] }]) {
      const client = await connect(config(metrics), { clientInfo: { name: 'claude-ai', version: '1.0.0' } });
      await client.callTool('lookup', { id: 'A-1' });
      await client.close();
    }

    expect(countsOf(BUILTIN_COUNTERS.toolCalls)).toEqual([]);
  });
});

describe('builtinCounterEnabled', () => {
  it.each([
    [{ enabled: true }, 'sessionsOpened', true],
    [{ enabled: true, include: ['sessions'] as const }, 'sessionsOpened', true],
    [{ enabled: true, include: ['tools'] as const }, 'authRejections', false],
    [{ enabled: true, include: ['auth'] as const }, 'authRejections', true],
    [undefined, 'httpRequests', false],
  ] as const)('%j serves %s: %s', (metrics, counter, expected) => {
    expect(builtinCounterEnabled(metrics as never, counter)).toBe(expected);
  });
});
