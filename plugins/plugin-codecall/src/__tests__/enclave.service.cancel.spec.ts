/**
 * EnclaveService and the signal of the call it runs a script for: aborting it ends the execution at once, with a
 * `cancelled` result, on both runtimes.
 */
import { getEventListeners } from 'node:events';

import type { CodeCallVmEnvironment } from '../codecall.symbol';
import CodeCallConfig from '../providers/code-call.config';
import { RunJournal } from '../runs/run-journal';
import EnclaveService from '../services/enclave.service';
import type { CodeCallRunResult, CodeCallScriptRunSpec, CodeCallScriptRuntime } from '../services/runtime';

type ToolCall = CodeCallVmEnvironment['callTool'];

function environmentWith(callTool: ToolCall): CodeCallVmEnvironment {
  return { callTool, getTool: () => undefined };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

/** A service whose scripts run in `run` instead of a sandbox, and how often a runner was disposed. */
function serviceRunning(run: (spec: CodeCallScriptRunSpec) => Promise<CodeCallRunResult>) {
  const counts = { runs: 0, disposed: 0 };
  const runtime: CodeCallScriptRuntime = {
    name: 'node-vm',
    createRunner: async (spec) => ({
      run: () => {
        counts.runs += 1;
        return run(spec);
      },
      dispose: () => {
        counts.disposed += 1;
      },
    }),
  };
  const service = new EnclaveService(new CodeCallConfig({}), undefined, { 'node-vm': runtime, interpreter: runtime });
  return { service, counts };
}

const RETURNED: CodeCallRunResult = {
  success: true,
  value: 1,
  stats: { duration: 1, toolCallCount: 0, iterationCount: 0, startTime: 0, endTime: 1 },
};
const noTool = environmentWith(async () => undefined as never);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('EnclaveService with the signal of a call', () => {
  it.each(['node-vm', 'interpreter'] as const)(
    'ends the execution on %s once the signal aborts, while a tool still runs',
    async (runtime) => {
      const started = deferred<void>();
      const answer = deferred<{ total: number }>();
      const callTool = (async () => {
        started.resolve();
        return answer.promise;
      }) as unknown as ToolCall;
      const service = new EnclaveService(new CodeCallConfig({ vm: { preset: 'secure', runtime } }));
      const cancelled = new AbortController();
      const journal = new RunJournal();

      const execution = service.execute(
        "return await callTool('orders.get', {});",
        environmentWith(callTool),
        journal,
        undefined,
        cancelled.signal,
      );
      await started.promise;
      cancelled.abort();
      const result = await execution;
      answer.resolve({ total: 3 });

      expect(result).toMatchObject({ success: false, cancelled: true, timedOut: false, error: { code: 'CANCELLED' } });
      expect(journal.entriesSoFar()).toMatchObject([{ tool: 'orders.get', outcome: 'unfinished' }]);
    },
  );

  it('does not start a script whose signal aborted before', async () => {
    const { service, counts } = serviceRunning(async () => RETURNED);

    const result = await service.execute('return 1;', noTool, undefined, undefined, AbortSignal.abort());

    expect(result).toMatchObject({ success: false, cancelled: true });
    expect(counts).toEqual({ runs: 0, disposed: 1 });
  });

  it.each([
    ['returns', (run: ReturnType<typeof deferred<CodeCallRunResult>>) => run.resolve(RETURNED)],
    ['fails', (run: ReturnType<typeof deferred<CodeCallRunResult>>) => run.reject(new Error('sandbox failed'))],
  ])('disposes the runner of a cancelled script once its run %s', async (_how, end) => {
    const run = deferred<CodeCallRunResult>();
    const { service, counts } = serviceRunning(() => run.promise);
    const cancelled = new AbortController();

    const execution = service.execute('return 1;', noTool, undefined, undefined, cancelled.signal);
    await settle();
    cancelled.abort();
    await execution;
    expect(counts).toEqual({ runs: 1, disposed: 0 });

    end(run);
    await settle();
    expect(counts.disposed).toBe(1);
  });

  it('hands a cancelled script the failure of the call it waits for, so that it ends', async () => {
    const answer = deferred<never>();
    const { service, counts } = serviceRunning(async ({ toolHandler }) => {
      const params = ['orders.get', {}, { callIndex: 0 }] as unknown as Parameters<typeof toolHandler>;
      await toolHandler(...params).catch(() => undefined);
      return RETURNED;
    });
    const cancelled = new AbortController();

    const callTool = (() => answer.promise) as unknown as ToolCall;
    const execution = service.execute('return 1;', environmentWith(callTool), undefined, undefined, cancelled.signal);
    await settle();
    cancelled.abort();
    await execution;
    answer.reject(new Error('aborted'));
    await settle();

    expect(counts).toEqual({ runs: 1, disposed: 1 });
  });

  it('stops listening to the signal once the script returned', async () => {
    const { service, counts } = serviceRunning(async () => RETURNED);
    const { signal } = new AbortController();

    const result = await service.execute('return 1;', noTool, undefined, undefined, signal);

    expect(result).toMatchObject({ success: true, result: 1 });
    expect(result.cancelled).toBeUndefined();
    expect(getEventListeners(signal, 'abort')).toHaveLength(0);
    expect(counts.disposed).toBe(1);
  });
});
