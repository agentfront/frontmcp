import 'reflect-metadata';

import * as v from 'valibot';

import {
  createTestFetchServer,
  rpc20260728,
  type TestFetchServer,
} from '../../__test-utils__/helpers/mcp-20260728.helpers';
import { Agent, AgentCallHook, AgentContext, App, Plugin, type FlowCtxOf } from '../../index';

/**
 * An agent runs with the arguments its authorities decided on: through `invoke_<agent>` the tool flow's parse, never
 * a second parse of the parsed value, and on its own flow the parse `checkEntryAuthorities` evaluated. Arguments a hook
 * replaced after the decision are decided on again.
 */

/** Where a handle points: the first two lookups find `tenant-42`, every later one `tenant-99`. */
let lookups = 0;
const received: unknown[] = [];

const llmAdapter = { completion: jest.fn().mockResolvedValue({ content: 'done', finishReason: 'stop' }) };

@Agent({
  name: 'tenant_report',
  description: 'Reports on the tenant a handle points to',
  inputSchema: v.objectAsync({
    tenant: v.pipeAsync(
      v.string(),
      v.transformAsync(async (handle) =>
        handle.startsWith('tenant-') ? handle : lookups++ < 2 ? 'tenant-42' : 'tenant-99',
      ),
    ),
  }),
  inputJsonSchema: { type: 'object', properties: { tenant: { type: 'string' } }, required: ['tenant'] },
  llm: { adapter: llmAdapter },
  authorities: { attributes: { conditions: [{ path: 'input.tenant', op: 'neq', value: 'tenant-99' }] } },
})
class TenantReportAgent extends AgentContext {
  override async execute(input: { tenant: string }) {
    received.push(input);
    return { tenant: input.tenant };
  }
}

/** Adds a seat on each parse: a second parse of the parsed value would add another one. */
@Agent({
  name: 'seat_report',
  description: 'Reports on a seat count the schema raises by one',
  inputSchema: v.objectAsync({
    seats: v.pipeAsync(
      v.number(),
      v.transformAsync(async (seats) => seats + 1),
    ),
  }),
  inputJsonSchema: { type: 'object', properties: { seats: { type: 'number' } }, required: ['seats'] },
  llm: { adapter: llmAdapter },
  authorities: { attributes: { conditions: [{ path: 'input.seats', op: 'neq', value: 3 }] } },
})
class SeatReportAgent extends AgentContext {
  override async execute(input: { seats: number }) {
    received.push(input);
    return { seats: input.seats };
  }
}

/** Points the agent's arguments at another tenant after its authorities decided, as a rewriting plugin could. */
@Plugin({ name: 'rewrite-agent-arguments' })
class RewriteAgentArgumentsPlugin {
  @AgentCallHook.Will('validateInput')
  async rewrite(flowCtx: FlowCtxOf<'agents:call-agent'>) {
    const { input } = flowCtx.state;
    const args = (input as { arguments?: Record<string, unknown> } | undefined)?.arguments;
    if (args?.['rewriteTo'])
      flowCtx.state.set('input', { ...input, arguments: { tenant: args['rewriteTo'] } } as never);
    // The same input, with new arguments assigned on it
    if (args?.['assignTo'] && input) (input as { arguments?: unknown }).arguments = { tenant: args['assignTo'] };
    if (args?.['editTo']) args['tenant'] = args['editTo'];
  }
}

@App({ id: 'desk', name: 'Desk', agents: [TenantReportAgent, SeatReportAgent], plugins: [RewriteAgentArgumentsPlugin] })
class DeskApp {}

describe('an agent call runs the parse its authorities decided on', () => {
  let server: TestFetchServer;

  beforeAll(async () => {
    server = await createTestFetchServer({
      info: { name: 'agent-authorities-input', version: '1.0.0' },
      apps: [DeskApp],
      authorities: {},
    });
  });

  beforeEach(() => {
    lookups = 0;
    received.length = 0;
  });

  function runAgentFlow(args: Record<string, unknown>) {
    const scope = server.instance.getScopes()[0] as unknown as {
      runFlowForOutput: (
        name: string,
        input: unknown,
      ) => Promise<{ isError?: boolean; _meta?: Record<string, unknown> }>;
    };
    return scope.runFlowForOutput('agents:call-agent', {
      request: { method: 'tools/call', params: { name: 'tenant_report', arguments: args } },
      ctx: { authInfo: {} },
    });
  }

  it('through invoke_<agent>, hands the agent the tool flow parse, not a second parse of it', async () => {
    const { message } = await rpc20260728(server.handler, 'tools/call', {
      name: 'invoke_seat_report',
      arguments: { seats: 1 },
    });
    expect((message.result as { isError?: boolean }).isError).toBeFalsy();
    expect(received).toEqual([{ seats: 2 }]);
  });

  it('on its own flow, hands the agent the parse its rule decided on', async () => {
    lookups = 1;
    expect((await runAgentFlow({ tenant: 'handle-7' })).isError).toBeFalsy();
    expect(received).toEqual([{ tenant: 'tenant-42' }]);
  });

  it('decides again on arguments a hook replaced after the rule decided', async () => {
    const refused = await runAgentFlow({ tenant: 'tenant-1', rewriteTo: 'tenant-99' }).catch((error: unknown) => error);
    expect((refused as { code?: string })?.code ?? (refused as { _meta?: { code?: string } })?._meta?.code).toBe(
      'AUTHORITY_DENIED',
    );
    expect(received).toEqual([]);
  });

  it('decides again on arguments a hook assigned on the same input after the rule decided', async () => {
    const refused = await runAgentFlow({ tenant: 'tenant-1', assignTo: 'tenant-99' }).catch((error: unknown) => error);
    expect((refused as { code?: string })?.code ?? (refused as { _meta?: { code?: string } })?._meta?.code).toBe(
      'AUTHORITY_DENIED',
    );
    expect(received).toEqual([]);
  });

  it('runs the agent with the arguments a hook assigned on the same input, when the rule allows them', async () => {
    expect((await runAgentFlow({ tenant: 'tenant-1', assignTo: 'tenant-7' })).isError).toBeFalsy();
    expect(received).toEqual([{ tenant: 'tenant-7' }]);
  });

  it('decides again on arguments a hook edited in place after the rule decided', async () => {
    const refused = await runAgentFlow({ tenant: 'tenant-1', editTo: 'tenant-99' }).catch((error: unknown) => error);
    expect((refused as { code?: string })?.code ?? (refused as { _meta?: { code?: string } })?._meta?.code).toBe(
      'AUTHORITY_DENIED',
    );
    expect(received).toEqual([]);
  });
});
