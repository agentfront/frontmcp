/**
 * A key under `@FrontMcp({ future })` that 2.0 does not read logs one warning instead of failing validation: a 1.15
 * flag whose behaviour became the default names its BREAKING_CHANGES.v2.md entry.
 */
import 'reflect-metadata';

import { App, frontMcpMetadataSchema, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../common';
import { FrontMcpInstance } from '../../front-mcp/front-mcp';
import { REMOVED_FUTURE_FLAGS, warnIfUnknownFutureFlags } from '../future-flags.check';

const CATALOG = 'https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md';

describe('warnIfUnknownFutureFlags', () => {
  it('names the entry of each 1.15 flag 2.0 made the behaviour, once per config', () => {
    const warn = jest.fn();
    const future = { finalizeHookAnswers: true, reservedClaims: true, builtInHost: true };

    warnIfUnknownFutureFlags({ logger: { warn }, future });
    warnIfUnknownFutureFlags({ logger: { warn }, future });

    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'future.finalizeHookAnswers is no longer an option: its behaviour is the default in 2.0, so the setting is ' +
        `ignored. Remove it from @FrontMcp. See ${CATALOG}#bc2-011-a-hooks-answer-to-a-tool-call-is-the-tools-output`,
      'future.reservedClaims is no longer an option: its behaviour is the default in 2.0, so the setting is ' +
        `ignored. Remove it from @FrontMcp. See ${CATALOG}#bc2-007-frontmcp-alone-sets-the-claims-that-tell-a-person-from-a-machine`,
      'future.builtInHost is no longer an option: its behaviour is the default in 2.0, so the setting is ignored. ' +
        `Remove it from @FrontMcp. See ${CATALOG}#bc2-001-the-built-in-host-serves-every-node-server`,
    ]);
  });

  it('covers the nine removed flags', () => {
    expect(Object.keys(REMOVED_FUTURE_FLAGS).sort()).toEqual([
      'builtInHost',
      'finalizeAfterStream',
      'finalizeHookAnswers',
      'reservedClaims',
      'strictAvailableWhen',
      'strictRequestHost',
      'strictThrottleStorage',
      'uniqueEntryNames',
      'uniqueFlowNames',
    ]);
  });

  it('names the entry of future.strictRequestHost (1.15.10), set true or false', () => {
    for (const value of [true, false]) {
      const warn = jest.fn();

      warnIfUnknownFutureFlags({ logger: { warn }, future: { strictRequestHost: value } });

      expect(warn.mock.calls.map(([message]) => message)).toEqual([
        'future.strictRequestHost is no longer an option: its behaviour is the default in 2.0, so the setting is ' +
          `ignored. Remove it from @FrontMcp. See ${CATALOG}#bc2-210-a-server-whose-address-follows-the-request-takes-no-client-assertion`,
      ]);
    }
  });

  it('names a key that never was a flag as not an option', () => {
    const warn = jest.fn();

    warnIfUnknownFutureFlags({ logger: { warn }, future: { builtinHost: true } });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(
      'future.builtinHost is not a FrontMCP option and is ignored. 2.0 has no future flags; the 1.15 flags it made ' +
        `the default are listed in ${CATALOG}`,
    );
  });

  it('says nothing without future, or with an empty one', () => {
    const warn = jest.fn();

    warnIfUnknownFutureFlags({ logger: { warn } });
    warnIfUnknownFutureFlags({ logger: { warn }, future: {} });

    expect(warn).not.toHaveBeenCalled();
  });
});

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({ id: 'desk', name: 'Desk', tools: [PingTool] })
class DeskApp {}

describe('a removed future flag in the server config', () => {
  const config = {
    info: { name: 'future-flags', version: '1.0.0' },
    apps: [DeskApp],
    future: { uniqueEntryNames: false, strictThrottleStorage: true, builtInHost: true, strictRequestHost: false },
  } as unknown as FrontMcpConfigInput;

  it('passes validation and stays in the parsed config', () => {
    const parsed = frontMcpMetadataSchema.parse(config) as { future?: Record<string, unknown> };

    expect(parsed.future).toEqual({
      uniqueEntryNames: false,
      strictThrottleStorage: true,
      builtInHost: true,
      strictRequestHost: false,
    });
  });

  it('starts the server with one warning per flag', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const instance = await FrontMcpInstance.createForGraph({
      ...config,
      logging: { level: LogLevel.Warn },
    } as FrontMcpConfigInput);
    try {
      const lines = warn.mock.calls.map((args) => args.map(String).join(' '));
      expect(lines.filter((line) => line.includes('future.uniqueEntryNames is no longer an option'))).toHaveLength(1);
      expect(lines.filter((line) => line.includes('#bc2-016-a-throttlestorage'))).toHaveLength(1);
      expect(lines.filter((line) => line.includes('future.builtInHost is no longer an option'))).toHaveLength(1);
      expect(lines.filter((line) => line.includes('future.strictRequestHost is no longer an option'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
      await instance.shutdown();
    }
  });
});
