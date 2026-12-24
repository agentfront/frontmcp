// file: plugins/plugin-codecall/src/__tests__/codecall-direct-call.spec.ts

/**
 * The gate that refuses a client's direct `tools/call` of a tool CodeCall hides (#678), and how it
 * tells an in-process dispatch from a client's call.
 */
import {
  getRunningTool,
  ScopeEntry,
  ToolNotFoundError,
  type FlowCtxOf,
  type ToolCallExtra,
  type ToolEntry,
} from '@frontmcp/sdk';

import CodeCallPlugin from '../codecall.plugin';
import { asCodeCallDispatch, isInProcessDispatch } from '../security';
import { ExecuteTool } from '../tools';

jest.mock('@frontmcp/sdk', () => ({
  ...jest.requireActual<typeof import('@frontmcp/sdk')>('@frontmcp/sdk'),
  getRunningTool: jest.fn(),
}));

const runningTool = getRunningTool as jest.MockedFunction<typeof getRunningTool>;

beforeEach(() => {
  runningTool.mockReturnValue(undefined);
});

type CallToolFlowCtx = FlowCtxOf<'tools:call-tool'>;

function flowCtxFor(
  tool: {
    name: string;
    fullName: string;
    owner?: { kind: string; id: string };
    metadata?: Record<string, unknown>;
    record?: { provide: unknown };
  },
  ctx: unknown,
  requested?: string,
): CallToolFlowCtx {
  return {
    rawInput: { request: { method: 'tools/call', params: { name: requested ?? tool.name } }, ctx },
    state: { tool: { metadata: {}, ...tool }, input: requested ? { name: requested } : undefined },
  } as unknown as CallToolFlowCtx;
}

/** The mark of a call CodeCall judged for a tool: the one `isJudged` recognizes, called by `name`. */
const judged = (isJudged: () => boolean, name = 'users:list') => ({ name, isJudged });

const hiddenTool = { name: 'users:list', fullName: 'crm:users:list', owner: { kind: 'app', id: 'crm' } };

describe('isInProcessDispatch', () => {
  it('is false for a client call context', () => {
    expect(isInProcessDispatch({ authInfo: {}, surface: 'mcp' })).toBe(false);
  });

  it.each([undefined, null, 'ctx'])('is false for a call context of %p', (ctx) => {
    expect(isInProcessDispatch(ctx)).toBe(false);
  });

  it("is true for CodeCall's own dispatch", () => {
    expect(
      isInProcessDispatch(
        asCodeCallDispatch(
          { authInfo: {}, surface: 'mcp' },
          judged(() => true),
        ),
      ),
    ).toBe(true);
  });

  it("is true for the SDK's trusted in-process dispatch", () => {
    expect(isInProcessDispatch({ authInfo: {}, internalCall: true })).toBe(true);
  });

  it('is true inside a running tool', () => {
    runningTool.mockReturnValue({ name: 'sendElicitationResult', fullName: 'sendElicitationResult' });
    expect(isInProcessDispatch({})).toBe(true);
  });

  it('is not carried by a copied JSON context', () => {
    const marked = asCodeCallDispatch(
      { surface: 'mcp' },
      judged(() => true),
    );
    expect(isInProcessDispatch(JSON.parse(JSON.stringify(marked)))).toBe(false);
  });
});

function pluginFor(mode: 'codecall_only' | 'codecall_opt_in' | 'metadata_driven' = 'codecall_only') {
  const plugin = new CodeCallPlugin({ mode });
  const logger = { verbose: jest.fn(), warn: jest.fn(), child: () => logger };
  jest.spyOn(plugin, 'get').mockReturnValue(logger as never);
  return plugin;
}

describe('CodeCallPlugin.refuseToolNotJudged', () => {
  it("answers a call of CodeCall's own as for an unknown tool when the flow found another tool than it was made for", async () => {
    const isJudged = jest.fn(() => false);
    const ctx = flowCtxFor(hiddenTool, asCodeCallDispatch({ surface: 'mcp' }, judged(isJudged, 'users.list')));

    const refusal = pluginFor().refuseToolNotJudged(ctx);

    await expect(refusal).rejects.toBeInstanceOf(ToolNotFoundError);
    await expect(refusal).rejects.toThrow('Tool "users.list" not found');
    expect(isJudged).toHaveBeenCalledWith(expect.objectContaining({ fullName: 'crm:users:list' }));
  });

  it('answers the same, and logs it, when the flow is about to build another tool', () => {
    const logger = { warn: jest.fn() };
    const ctx: Pick<ToolCallExtra, 'beforeCreate'> = asCodeCallDispatch({}, { ...judged(() => false), logger });

    expect(() => ctx.beforeCreate?.(hiddenTool as unknown as ToolEntry)).toThrow('Tool "users:list" not found');
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { tool: 'crm:users:list' });
  });

  it.each([
    [
      'a call for the tool it was made for',
      asCodeCallDispatch(
        {},
        judged(() => true),
      ),
    ],
    ["a client's call", { surface: 'mcp' }],
    ["the SDK's in-process dispatch", { internalCall: true }],
    ['a call without a context', undefined],
  ])('lets %s through', async (_call, ctx) => {
    await expect(pluginFor().refuseToolNotJudged(flowCtxFor(hiddenTool, ctx))).resolves.toBeUndefined();
  });

  it('leaves a call that found no tool to the flow', async () => {
    const ctx = {
      rawInput: {
        ctx: asCodeCallDispatch(
          {},
          judged(() => false),
        ),
      },
      state: {},
    } as unknown as CallToolFlowCtx;
    await expect(pluginFor().refuseToolNotJudged(ctx)).resolves.toBeUndefined();
  });
});

describe('CodeCallPlugin.refuseDirectCallOfHiddenTool', () => {
  it("refuses a client's direct call of a hidden tool as an unknown tool, by the name it used", async () => {
    const refusal = pluginFor().refuseDirectCallOfHiddenTool(
      flowCtxFor(hiddenTool, { surface: 'mcp' }, 'crm:users:list'),
    );

    await expect(refusal).rejects.toBeInstanceOf(ToolNotFoundError);
    await expect(refusal).rejects.toThrow('Tool "crm:users:list" not found');
  });

  it("names the tool's own name when the requested name is not in the state", async () => {
    await expect(pluginFor().refuseDirectCallOfHiddenTool(flowCtxFor(hiddenTool, {}))).rejects.toThrow(
      'Tool "users:list" not found',
    );
  });

  it('refuses an app tool whose name only starts with codecall., as any other hidden tool', async () => {
    const lookalike = { name: 'codecall.export', fullName: 'crm.codecall.export', owner: { kind: 'app', id: 'crm' } };
    await expect(pluginFor().refuseDirectCallOfHiddenTool(flowCtxFor(lookalike, {}))).rejects.toBeInstanceOf(
      ToolNotFoundError,
    );
  });

  it('lets an app tool named with codecall. through when it opts into the listing, its one route', async () => {
    const lookalike = {
      name: 'codecall.export',
      fullName: 'crm.codecall.export',
      owner: { kind: 'app', id: 'crm' },
      metadata: { codecall: { visibleInListTools: true } },
    };
    await expect(pluginFor().refuseDirectCallOfHiddenTool(flowCtxFor(lookalike, {}))).resolves.toBeUndefined();
  });

  it("lets CodeCall's own meta-tools through", async () => {
    const execute = {
      name: 'codecall.execute',
      fullName: 'codecall.execute',
      owner: { kind: 'plugin', id: 'codecall' },
      record: { provide: class ConfiguredExecuteTool extends ExecuteTool {} },
    };
    await expect(pluginFor().refuseDirectCallOfHiddenTool(flowCtxFor(execute, {}))).resolves.toBeUndefined();
  });

  it('lets an in-process dispatch through', async () => {
    const ctx = flowCtxFor(
      hiddenTool,
      asCodeCallDispatch(
        { surface: 'mcp' },
        judged(() => true),
      ),
    );
    await expect(pluginFor().refuseDirectCallOfHiddenTool(ctx)).resolves.toBeUndefined();
  });

  it('lets a listed tool through', async () => {
    const listed = { ...hiddenTool, metadata: { codecall: { visibleInListTools: true } } };
    await expect(pluginFor().refuseDirectCallOfHiddenTool(flowCtxFor(listed, {}))).resolves.toBeUndefined();
  });

  it('lets every default tool through in codecall_opt_in mode', async () => {
    await expect(
      pluginFor('codecall_opt_in').refuseDirectCallOfHiddenTool(flowCtxFor(hiddenTool, {})),
    ).resolves.toBeUndefined();
  });

  it('refuses a tool with visibleInListTools: false in codecall_opt_in mode', async () => {
    const unlisted = { ...hiddenTool, metadata: { codecall: { visibleInListTools: false } } };
    await expect(
      pluginFor('codecall_opt_in').refuseDirectCallOfHiddenTool(flowCtxFor(unlisted, {})),
    ).rejects.toBeInstanceOf(ToolNotFoundError);
  });

  it.each(['codecall_opt_in', 'metadata_driven'] as const)(
    "refuses a visibility: 'hidden' tool in %s mode unless it sets visibleInListTools: true",
    async (mode) => {
      const hidden = { ...hiddenTool, metadata: { visibility: 'hidden' } };
      const optedIn = { ...hiddenTool, metadata: { visibility: 'hidden', codecall: { visibleInListTools: true } } };

      await expect(pluginFor(mode).refuseDirectCallOfHiddenTool(flowCtxFor(hidden, {}))).rejects.toBeInstanceOf(
        ToolNotFoundError,
      );
      await expect(pluginFor(mode).refuseDirectCallOfHiddenTool(flowCtxFor(optedIn, {}))).resolves.toBeUndefined();
    },
  );

  it("lets a visibility: 'hidden' tool of an app outside appIds through", async () => {
    const plugin = new CodeCallPlugin({ mode: 'codecall_only', appIds: ['billing'] });
    const logger = { verbose: jest.fn(), child: () => logger };
    jest.spyOn(plugin, 'get').mockReturnValue(logger as never);
    const hidden = { ...hiddenTool, metadata: { visibility: 'hidden' } };

    await expect(plugin.refuseDirectCallOfHiddenTool(flowCtxFor(hidden, {}))).resolves.toBeUndefined();
  });

  it('refuses a hidden tool that an adapter of an app in appIds provides', async () => {
    const plugin = new CodeCallPlugin({ mode: 'codecall_only', appIds: ['crm'] });
    const logger = { verbose: jest.fn(), child: () => logger };
    const scope = { tools: { lineageOf: () => [{ kind: 'app', id: 'crm' }] } };
    jest
      .spyOn(plugin, 'get')
      .mockImplementation(((token: unknown) => (token === ScopeEntry ? scope : logger)) as never);
    const adapterTool = { ...hiddenTool, owner: { kind: 'adapter', id: 'crm-openapi' } };

    await expect(plugin.refuseDirectCallOfHiddenTool(flowCtxFor(adapterTool, {}))).rejects.toBeInstanceOf(
      ToolNotFoundError,
    );
  });

  it("never refuses the server's own system tools", async () => {
    const systemTool = {
      name: 'sendElicitationResult',
      fullName: 'sendElicitationResult',
      owner: { kind: 'scope', id: '_system' },
    };
    await expect(pluginFor().refuseDirectCallOfHiddenTool(flowCtxFor(systemTool, {}))).resolves.toBeUndefined();
  });

  it('does nothing before the tool is known', async () => {
    const ctx = { rawInput: undefined, state: {} } as unknown as CallToolFlowCtx;
    await expect(pluginFor().refuseDirectCallOfHiddenTool(ctx)).resolves.toBeUndefined();
  });

  it('refuses a call with no call context', async () => {
    const ctx = { rawInput: undefined, state: { tool: { metadata: {}, ...hiddenTool } } } as unknown as CallToolFlowCtx;
    await expect(pluginFor().refuseDirectCallOfHiddenTool(ctx)).rejects.toBeInstanceOf(ToolNotFoundError);
  });
});
