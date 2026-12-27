// file: plugins/plugin-codecall/src/__tests__/node-vm-browser.spec.ts
//
// The `node-vm` runtime in a browser build (#1707): it loads `@enclave-vm/core/browser` through the
// `browser` variant of `#node-vm-enclave` and runs scripts in Enclave's interpreter, with CodeCall's
// tool-call sequence checks in place of the double VM's parent realm.

import type { ExecutionContext, ExecutionResult, SandboxAdapter } from '@enclave-vm/core';

import { CodeCallRuntimeError, type CodeCallScriptRunSpec } from '../services/runtime';
import { nodeVmEnclave as browserNodeVmEnclave } from '../services/runtime/browser-node-vm-enclave';
import { nodeVmEnclave } from '../services/runtime/node-vm-enclave';
import { createNodeVmRuntime, type NodeVmModule } from '../services/runtime/node-vm.runtime';
import {
  DEFAULT_RAPID_ENUMERATION_THRESHOLD,
  RAPID_ENUMERATION_MESSAGE,
  RAPID_ENUMERATION_WINDOW_MS,
  withSequenceChecks,
} from '../services/runtime/sequence-checks.adapter';

jest.setTimeout(30000);

function spec(overrides: Partial<CodeCallScriptRunSpec> = {}): CodeCallScriptRunSpec {
  return {
    timeoutMs: 5000,
    maxIterations: 10000,
    maxToolCalls: 100,
    maxSanitizeDepth: 20,
    maxSanitizeProperties: 500,
    toolHandler: jest.fn(async (name: string, args: Record<string, unknown>) => ({ name, args })),
    hostFunctions: { getTool: jest.fn((name: unknown) => ({ name })) },
    rapidEnumeration: {},
    ...overrides,
  };
}

const browserRuntime = (loader?: () => Promise<NodeVmModule>) => createNodeVmRuntime(loader, browserNodeVmEnclave);

describe('#node-vm-enclave', () => {
  it('names the full barrel and its double VM on Node', () => {
    expect(nodeVmEnclave).toMatchObject({ specifier: '@enclave-vm/core', sandbox: 'node-vm' });
  });

  it("names Enclave's browser entry and its interpreter in a browser build", async () => {
    expect(browserNodeVmEnclave).toMatchObject({ specifier: '@enclave-vm/core/browser', sandbox: 'interpreter' });
    const module = await browserNodeVmEnclave.load();
    expect(typeof module.Enclave).toBe('function');
    expect(typeof module.InterpreterAdapter).toBe('function');
  });
});

describe('node-vm runtime in a browser build', () => {
  it('runs a script with its tool calls and host functions through the real browser entry', async () => {
    const run = spec();
    const runner = await browserRuntime().createRunner(run);
    try {
      const result = await runner.run(
        "const user = await callTool('users.get', { id: 7 }); return { user, tool: getTool('users.get') };",
      );

      expect(result).toMatchObject({
        success: true,
        value: { user: { name: 'users.get', args: { id: 7 } }, tool: { name: 'users.get' } },
      });
      expect(runner).toMatchObject({ reportsRefusals: true });
    } finally {
      runner.dispose();
    }
  });

  it('gives the Enclave an InterpreterAdapter as its sandboxAdapter, and disposes both', async () => {
    const real = await browserNodeVmEnclave.load();
    const constructed: Array<Record<string, unknown>> = [];
    const enclaveDispose = jest.fn();
    class Enclave {
      constructor(options: Record<string, unknown>) {
        constructed.push(options);
      }
      run = jest.fn();
      dispose = enclaveDispose;
    }
    const adapterDispose = jest.fn();
    class InterpreterAdapter {
      execute = jest.fn();
      dispose = adapterDispose;
    }
    const runner = await browserRuntime(
      async () => ({ ...real, Enclave, InterpreterAdapter }) as unknown as NodeVmModule,
    ).createRunner(spec());
    runner.dispose();

    expect(constructed[0]?.['sandboxAdapter']).toEqual(expect.objectContaining({ execute: expect.any(Function) }));
    expect(enclaveDispose).toHaveBeenCalledTimes(1);
    expect(adapterDispose).toHaveBeenCalledTimes(1);
  });

  it('refuses a browser entry without an InterpreterAdapter', async () => {
    const error = await browserRuntime(async () => ({ Enclave: jest.fn() }) as unknown as NodeVmModule)
      .createRunner(spec())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(CodeCallRuntimeError);
    expect(error).toMatchObject({ code: 'RUNTIME_UNAVAILABLE', runtime: 'node-vm' });
    expect((error as Error).message).toContain('@enclave-vm/core/browser: it exports no InterpreterAdapter');
  });

  it('names the browser entry when it cannot be loaded', async () => {
    const error = await browserRuntime(() => Promise.reject(new Error('missing')))
      .createRunner(spec())
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ code: 'RUNTIME_UNAVAILABLE' });
    expect((error as Error).message).toContain('could not load @enclave-vm/core/browser');
    expect((error as Error).message).not.toContain('node:vm');
  });

  it('does not preload in a browser build', async () => {
    const loader = jest.fn();
    browserRuntime(loader).preload?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(loader).not.toHaveBeenCalled();
  });

  it('refuses the call past the rapid-enumeration threshold and reports it', async () => {
    const run = spec({ rapidEnumeration: { threshold: 3 } });
    const runner = await browserRuntime().createRunner(run);
    try {
      const result = await runner.run("for (let i = 0; i < 5; i++) { await callTool('users.get', { id: i }); }");

      expect(result).toMatchObject({
        success: false,
        refusedCall: { code: 'SUSPICIOUS_SEQUENCE', pattern: 'RAPID_ENUMERATION' },
      });
      expect(result.error?.message).toContain('[RAPID_ENUMERATION]');
      expect(run.toolHandler).toHaveBeenCalledTimes(3);
    } finally {
      runner.dispose();
    }
  });

  it('applies a per-tool override', async () => {
    const run = spec({ rapidEnumeration: { threshold: 2, overrides: { 'users.list': 4 } } });
    const runner = await browserRuntime().createRunner(run);
    try {
      const result = await runner.run("for (let i = 0; i < 4; i++) { await callTool('users.list', {}); } return 'ok';");
      expect(result).toMatchObject({ success: true, value: 'ok' });
    } finally {
      runner.dispose();
    }
  });
});

describe('withSequenceChecks', () => {
  function capture(): { adapter: SandboxAdapter; contexts: ExecutionContext[]; dispose: jest.Mock } {
    const contexts: ExecutionContext[] = [];
    const dispose = jest.fn();
    const adapter: SandboxAdapter = {
      reportsStatements: true,
      execute: async <T>(_code: string, context: ExecutionContext) => {
        contexts.push(context);
        return { success: true, value: undefined as T, stats: {} } as unknown as ExecutionResult<T>;
      },
      dispose,
    };
    return { adapter, contexts, dispose };
  }

  function contextOf(extra: Partial<ExecutionContext> = {}): ExecutionContext {
    return { config: {}, stats: {}, ...extra } as unknown as ExecutionContext;
  }

  async function checkOf(policy: Parameters<typeof withSequenceChecks>[1], extra?: Partial<ExecutionContext>) {
    const { adapter, contexts } = capture();
    const base = contextOf(extra);
    await withSequenceChecks(adapter, policy).execute('', base);
    const context = contexts[0] as ExecutionContext;
    return { context, check: (name: string) => context.beforeToolCall?.(name, {}) };
  }

  afterEach(() => jest.useRealTimers());

  it("keeps the adapter's flags and the context it was given, and disposes the adapter", async () => {
    const { adapter, contexts, dispose } = capture();
    const wrapped = withSequenceChecks(adapter, {});
    const base = contextOf({ maxToolResultBytes: 9 });
    await wrapped.execute('', base);
    wrapped.dispose();

    expect(wrapped.reportsStatements).toBe(true);
    expect(contexts[0]?.maxToolResultBytes).toBe(9);
    expect(Object.getPrototypeOf(contexts[0])).toBe(base);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it(`allows ${DEFAULT_RAPID_ENUMERATION_THRESHOLD} calls to one tool by default and refuses the next`, async () => {
    const onRefusedCall = jest.fn();
    const { check } = await checkOf({}, { onRefusedCall });
    for (let i = 0; i < DEFAULT_RAPID_ENUMERATION_THRESHOLD; i++) expect(check('a')).toBe(true);
    expect(check('b')).toBe(true);

    expect(() => check('a')).toThrow(RAPID_ENUMERATION_MESSAGE);
    expect(onRefusedCall).toHaveBeenCalledWith({
      code: 'SUSPICIOUS_SEQUENCE',
      toolName: 'a',
      pattern: 'RAPID_ENUMERATION',
    });
  });

  it('counts only the calls inside the window', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const { check } = await checkOf({ threshold: 2 });
    check('a');
    check('a');
    jest.setSystemTime(1_000_000 + RAPID_ENUMERATION_WINDOW_MS);
    expect(check('a')).toBe(true);
  });

  it('reads an override only as an own property', async () => {
    const { check } = await checkOf({ threshold: 1, overrides: { a: 3 } });
    check('a');
    check('a');
    check('a');
    expect(() => check('a')).toThrow(RAPID_ENUMERATION_MESSAGE);
    check('toString');
    expect(() => check('toString')).toThrow(RAPID_ENUMERATION_MESSAGE);
  });

  it('exempts replayed calls and counts them at their recorded times', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const replayedCalls = [
      { callIndex: 0, toolName: 'a', elapsedMs: 0 },
      { callIndex: 1, toolName: 'a', elapsedMs: 100 },
      { callIndex: 2, toolName: 'a', elapsedMs: 9_000 },
    ];
    const { check } = await checkOf({ threshold: 2 }, { replayedCalls, replayedCallsResumeAtMs: 9_500 });
    expect(check('a')).toBe(true);
    expect(check('a')).toBe(true);
    expect(check('a')).toBe(true);

    expect(check('a')).toBe(true);
    expect(() => check('a')).toThrow(RAPID_ENUMERATION_MESSAGE);
  });

  it('goes on with the replay after a call it refused, which the record does not hold', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    const replayedCalls = [
      { callIndex: 0, toolName: 'users.list', elapsedMs: 0 },
      { callIndex: 1, toolName: 'audit.note', elapsedMs: 1_000 },
      { callIndex: 2, toolName: 'users.delete', elapsedMs: 60_000 },
    ];
    const { check } = await checkOf({}, { replayedCalls, replayedCallsResumeAtMs: 64_000 });
    check('users.list');
    expect(() => check('messages.send')).toThrow('EXFIL_LIST_SEND');

    expect(check('audit.note')).toBe(true);
    expect(check('users.delete')).toBe(true);
    expect(check('messages.send')).toBe(true);
  });

  it('judges a call that differs from the record with the latest replayed call at now', async () => {
    const replayedCalls = [
      { callIndex: 0, toolName: 'users.list', elapsedMs: 0 },
      { callIndex: 1, toolName: 'audit.note', elapsedMs: 60_000 },
    ];
    const { check } = await checkOf({}, { replayedCalls, replayedCallsResumeAtMs: 90_000 });
    check('users.list');
    expect(() => check('messages.send')).toThrow('EXFIL_LIST_SEND');
  });

  it('runs live from the first call that differs from the record', async () => {
    const replayedCalls = [
      { callIndex: 0, toolName: 'a', elapsedMs: 0 },
      { callIndex: 1, toolName: 'a', elapsedMs: 1 },
    ];
    const { check } = await checkOf({ threshold: 1 }, { replayedCalls });
    expect(check('b')).toBe(true);
    expect(check('a')).toBe(true);
    expect(() => check('a')).toThrow(RAPID_ENUMERATION_MESSAGE);
  });
});
