/**
 * A run looks its entry up at its start, with its hooks, and again when the hooks change meanwhile, so that both are of
 * one version of a package.
 */
import 'reflect-metadata';

import { EntryUpdatingError } from '../../errors';
import HookRegistry from '../../hooks/hook.registry';
import {
  Agent,
  AgentContext,
  App,
  FlowHooksOf,
  FrontMcpInstance,
  LogLevel,
  Plugin,
  Prompt,
  PromptContext,
  Resource,
  ResourceContext,
  ResourceTemplate,
  Tool,
  ToolContext,
  type FlowName,
  type FrontMcpConfigInput,
} from '../../index';
import type { Scope } from '../../scope/scope.instance';
import CallToolFlow from '../../tool/flows/call-tool.flow';

const executed = jest.fn();

@Tool({ name: 'pay', inputSchema: {} })
class PayTool extends ToolContext {
  async execute() {
    executed();
    return 'paid';
  }
}

@App({ id: 'billing', name: 'Billing', tools: [PayTool] })
class BillingApp {}

describe('a call whose hooks change while its tool is looked up', () => {
  const lookups = jest.spyOn(CallToolFlow, 'resolveHookOwnerId');

  /** What a call answers when the hooks are other ones after each of so many lookups. */
  async function answerAfter(changes: number): Promise<unknown> {
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'entry-lookups', version: '1.0.0' },
      apps: [BillingApp],
      logging: { level: LogLevel.Off },
    });
    lookups.mockClear();
    executed.mockClear();
    const { calls } = lookups.mock;
    const revision = jest
      .spyOn(HookRegistry.prototype, 'revision', 'get')
      .mockImplementation(() => Math.min(calls.length, changes));
    try {
      return await server.callTool('pay', {}).catch((error: unknown) => error);
    } finally {
      revision.mockRestore();
      await server.dispose();
    }
  }

  it.each([0, 1, 9])('looks it up once more for each of %i changes', async (changes) => {
    expect(JSON.stringify(await answerAfter(changes))).toContain('paid');
    expect(lookups).toHaveBeenCalledTimes(changes + 1);
    expect(executed).toHaveBeenCalledTimes(1);
  });

  it('is refused after 10 lookups, without a run of the tool', async () => {
    const answer = await answerAfter(Infinity);

    expect(answer).toEqual(
      expect.objectContaining({
        isError: true,
        _meta: expect.objectContaining({ code: 'ENTRY_UPDATING', retryable: true }),
      }),
    );
    expect(lookups).toHaveBeenCalledTimes(10);
    expect(executed).not.toHaveBeenCalled();
    expect(new EntryUpdatingError().statusCode).toBe(503);
  });
});

describe('an entry that is registered while a request for it runs', () => {
  @Tool({ name: 'refund', inputSchema: {} })
  class RefundTool extends ToolContext {
    async execute() {
      return 'refunded';
    }
  }

  @Prompt({ name: 'reminder', arguments: [] })
  class ReminderPrompt extends PromptContext {
    async execute() {
      return { messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'please pay' } }] };
    }
  }

  @Resource({ name: 'invoices', uri: 'billing://invoices' })
  class InvoicesResource extends ResourceContext {
    async execute(uri: string) {
      return { contents: [{ uri, text: 'all invoices' }] };
    }
  }

  @ResourceTemplate({ name: 'archive', uriTemplate: 'billing://archive/{year}' })
  class ArchiveResource extends ResourceContext<{ year: string }> {
    async yearCompleter() {
      return { values: ['2026'] };
    }
    async execute(uri: string) {
      return { contents: [{ uri, text: 'one year' }] };
    }
  }

  @Agent({ name: 'cashier', inputSchema: {}, llm: { adapter: { completion: async () => ({ content: '' }) } as never } })
  class CashierAgent extends AgentContext {}

  @App({ id: 'desk', name: 'Desk', tools: [PayTool], agents: [CashierAgent] })
  class DeskApp {}

  @Agent({ name: 'clerk', inputSchema: {}, llm: { adapter: { completion: async () => ({ content: '' }) } as never } })
  class ClerkAgent extends AgentContext {
    override async execute() {
      return { note: 'filed' };
    }
  }

  @App({
    id: 'later',
    name: 'Later',
    tools: [RefundTool],
    prompts: [ReminderPrompt],
    resources: [InvoicesResource, ArchiveResource],
    agents: [ClerkAgent],
  })
  class LaterApp {}

  /** What a hook of the server does before each find stage. */
  let beforeFind: () => void = () => undefined;

  @Plugin({ name: 'registers' })
  class RegistersPlugin {
    @(FlowHooksOf('tools:call-tool').Will('findTool'))
    @(FlowHooksOf('prompts:get-prompt').Will('findPrompt'))
    @(FlowHooksOf('resources:read-resource').Will('findResource'))
    @(FlowHooksOf('completion:complete').Will('findReference'))
    @(FlowHooksOf('agents:call-agent').Will('findAgent'))
    register() {
      beforeFind();
    }
  }

  async function scopeOf(config: Partial<FrontMcpConfigInput>): Promise<Scope> {
    const server = await FrontMcpInstance.createForGraph({
      info: { name: 'entry-lookups', version: '1.0.0' },
      logging: { level: LogLevel.Off },
      ...config,
    } as FrontMcpConfigInput);
    return server.getScopes()[0] as Scope;
  }

  it.each<[string, FlowName, string, object, string, string]>([
    ['tool', 'tools:call-tool', 'tools/call', { name: 'refund', arguments: {} }, 'refunded', 'not found'],
    ['prompt', 'prompts:get-prompt', 'prompts/get', { name: 'reminder' }, 'please pay', 'not found'],
    [
      'resource',
      'resources:read-resource',
      'resources/read',
      { uri: 'billing://invoices' },
      'all invoices',
      'not found',
    ],
    [
      'resource it completes',
      'completion:complete',
      'completion/complete',
      {
        ref: { type: 'ref/resource', uri: 'billing://archive/{year}' },
        argument: { name: 'year', value: '' },
      },
      '2026',
      '"values":[]',
    ],
    ['agent', 'agents:call-agent', 'tools/call', { name: 'clerk', arguments: {} }, 'filed', 'not found'],
  ])('is the %s the next request finds', async (_kind, flow, method, params, served, unknown) => {
    const later = await scopeOf({ apps: [LaterApp] });
    const own = await scopeOf({ apps: [DeskApp], plugins: [RegistersPlugin] });
    beforeFind = () => {
      own.tools.adoptFromChild(later.tools as never, later.tools.owner);
      own.prompts.adoptFromChild(later.prompts as never, later.prompts.owner);
      own.resources.adoptFromChild(later.resources as never, later.resources.owner);
      own.agents?.adoptFromChild(later.agents as never, later.agents?.owner as never);
    };
    const answer = async () => {
      const answered = own.runFlowForOutput(flow, { request: { method, params }, ctx: { authInfo: {} } } as never);
      return JSON.stringify(await answered.catch((error: Error) => error.message));
    };

    expect(await answer()).toContain(unknown);
    expect(await answer()).toContain(served);
  });

  it('is not found, rather than unavailable, for a call from another tool', async () => {
    const later = await scopeOf({ apps: [LaterApp] });
    const own = await scopeOf({ apps: [DeskApp], plugins: [RegistersPlugin] });
    beforeFind = () => own.tools.adoptFromChild(later.tools as never, later.tools.owner);
    const request = { method: 'tools/call', params: { name: 'refund', arguments: {} } };

    const answered = own.runFlowForOutput('tools:call-tool', {
      request,
      ctx: { authInfo: {}, internalCall: true },
    } as never);

    await expect(answered).rejects.toMatchObject({ code: 'TOOL_NOT_FOUND' });
  });
});
