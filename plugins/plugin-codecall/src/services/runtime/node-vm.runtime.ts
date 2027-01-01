// file: plugins/plugin-codecall/src/services/runtime/node-vm.runtime.ts
//
// The `node-vm` runtime: Enclave's `Enclave`, from the entry point the build picks through
// `#node-vm-enclave`.
//
// ON NODE it loads the full `@enclave-vm/core` barrel and runs scripts in its `node:vm` double VM.
// Cloudflare Workers provide `node:vm` only as a non-functional `nodejs_compat` stub, so in a Worker
// this runtime refuses to run instead of reaching it.
//
// IN A BROWSER BUILD it loads `@enclave-vm/core/browser` and runs scripts in Enclave's interpreter
// (`InterpreterAdapter` as the `sandboxAdapter`): the same validation, transform, host functions,
// tool namespaces, sidecar, console and review, with the tool-call sequence checks applied by
// CodeCall in place of the double VM's parent realm.
//
// CONTAINMENT: this runtime runs scripts inside the host process. A script that exhausts the
// engine's native stack or the process heap can make Node itself write diagnostics to the
// process's stderr, or end the process, whatever the CodeCall preset. A deployment that keeps
// `node-vm` must contain that at the process boundary: a dedicated, memory-constrained child
// process or container per CodeCall host, with its stderr captured and its exit tolerated. Worker
// threads do not contain either outcome. The `interpreter` runtime does not depend on that boundary
// for this class of failure.

import type { CreateEnclaveOptions, Enclave, EnclaveRunOptions, SandboxAdapter } from '@enclave-vm/core';

import { getRuntimeContext } from '@frontmcp/utils';

import { nodeVmEnclave } from '#node-vm-enclave';

import { SANDBOX_DEFAULTS } from '../../sandbox-defaults';
import type { NodeVmEnclaveEntry, NodeVmModule } from './node-vm-enclave.types';
import { CodeCallRuntimeError } from './runtime.errors';
import {
  FIXED_ENCLAVE_OPTIONS,
  maxHostFunctionCallsOf,
  runOptionsOf,
  type CodeCallScriptRunner,
  type CodeCallScriptRunSpec,
  type CodeCallScriptRuntime,
} from './runtime.types';
import { withSequenceChecks } from './sequence-checks.adapter';

/** Whether this code runs in Cloudflare Workers, by the runtime's own documented identity. */
export function isCloudflareWorkersRuntime(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: unknown } }).navigator;
  return nav?.userAgent === 'Cloudflare-Workers';
}

const UNAVAILABLE_IN_WORKERS =
  "CodeCall vm.runtime 'node-vm' needs Node.js (node:vm); it is not available in Cloudflare Workers. " +
  "Set vm.runtime: 'interpreter' to run scripts in a Worker.";

export type { NodeVmEnclaveEntry, NodeVmModule } from './node-vm-enclave.types';

/** How the runtime loads its Enclave entry point; replaced in tests. */
export type NodeVmModuleLoader = () => Promise<NodeVmModule>;

/**
 * The Enclave options for a run spec. Every limit and protection is named here, so none of them is left to Enclave's
 * own default.
 */
export function toEnclaveOptions(spec: CodeCallScriptRunSpec): CreateEnclaveOptions {
  const { threshold, overrides } = spec.rapidEnumeration;
  return {
    ...FIXED_ENCLAVE_OPTIONS,
    adapter: 'vm',
    allowBuiltins: false,
    // The script's realm has only the globals AgentScript has.
    realmGlobals: 'allowlist',
    secureProxyConfig: SANDBOX_DEFAULTS.secureProxy,
    timeout: spec.timeoutMs,
    // A tool call still running when the time is up has as long again to answer.
    toolCallGraceMs: spec.timeoutMs,
    memoryLimit: spec.memoryLimitBytes ?? SANDBOX_DEFAULTS.memoryLimitBytes,
    maxGlobalFunctionCalls: maxHostFunctionCallsOf(spec.maxToolCalls),
    maxToolCalls: spec.maxToolCalls,
    maxIterations: spec.maxIterations,
    maxSanitizeDepth: spec.maxSanitizeDepth,
    maxSanitizeProperties: spec.maxSanitizeProperties,
    toolHandler: spec.toolHandler,
    sidecar: spec.sidecar,
    // getTool, mcpLog and mcpNotify are host functions: every call goes through the enclave's
    // global-function gate (abort state, call budget, sanitized results).
    allowFunctionsInGlobals: true,
    consoleHandler: spec.consoleHandler,
    globals: { ...spec.hostFunctions },
    // A namespace method call is exactly `callTool('ns.method', args, options)` in the sandbox,
    // with its tool-call cap, rate limit, suspicious-sequence checks and `throwOnError`.
    toolNamespaces: spec.toolNamespaces,
    review: spec.review,
    toolResultOrder: spec.toolResultOrder,
    clock: spec.clock,
    random: spec.random,
    doubleVm: {
      enabled: true,
      parentTimeoutBuffer: SANDBOX_DEFAULTS.parentTimeoutBufferMs,
      parentValidation: {
        validateOperationNames: true,
        maxOperationsPerSecond: SANDBOX_DEFAULTS.maxOperationsPerSecond,
        blockSuspiciousSequences: true,
        suspiciousPatterns: [],
        rapidEnumerationThreshold: threshold ?? SANDBOX_DEFAULTS.rapidEnumerationThreshold,
        rapidEnumerationOverrides: overrides ?? {},
      },
    },
  };
}

/**
 * An enclave for these options. The sandbox refuses a whole `toolNamespaces` configuration over one
 * name it can't bind; the service leaves such names out, and should one still get through, the
 * script runs without namespaces rather than failing (`callTool()` always works).
 */
function createEnclave(module: NodeVmModule, options: CreateEnclaveOptions): Pick<Enclave, 'run' | 'dispose'> {
  try {
    return new module.Enclave(options);
  } catch (error: unknown) {
    if (
      !options.toolNamespaces ||
      !(error instanceof TypeError) ||
      !error.message.startsWith('Invalid toolNamespaces')
    ) {
      throw error;
    }
    return new module.Enclave({ ...options, toolNamespaces: undefined });
  }
}

/** The run features the loaded Enclave names, none for one before 2.21.1 or one that cannot load. */
export function runFeaturesOf(module: Pick<NodeVmModule, 'ENCLAVE_RUN_FEATURES'> | undefined): readonly unknown[] {
  const features: unknown = module?.ENCLAVE_RUN_FEATURES;
  return Array.isArray(features) ? features : [];
}

/** The sandbox an Enclave from a browser entry runs scripts in: its interpreter, with CodeCall's sequence checks. */
function interpreterSandboxOf(module: NodeVmModule, specifier: string, spec: CodeCallScriptRunSpec): SandboxAdapter {
  if (typeof module.InterpreterAdapter !== 'function') {
    throw new CodeCallRuntimeError(
      'RUNTIME_UNAVAILABLE',
      'node-vm',
      `CodeCall vm.runtime 'node-vm' could not load ${specifier}: it exports no InterpreterAdapter here.`,
    );
  }
  return withSequenceChecks(new module.InterpreterAdapter(SANDBOX_DEFAULTS.pageInterpreter), spec.rapidEnumeration);
}

/** The options that differ in a browser build: there is no parent realm, whose checks {@link withSequenceChecks} makes. */
function pageOptionsOf(sandboxAdapter: SandboxAdapter): Partial<CreateEnclaveOptions> {
  return { sandboxAdapter, doubleVm: { parentValidation: {} } };
}

/**
 * The `node-vm` runtime, on the Enclave entry point of this build (`entry`): Node's double VM, or
 * Enclave's interpreter in a browser build.
 */
export function createNodeVmRuntime(
  loader?: NodeVmModuleLoader,
  entry: NodeVmEnclaveEntry = nodeVmEnclave,
): CodeCallScriptRuntime {
  const loadModule = loader ?? (() => entry.load());
  const { specifier } = entry;
  const cannotLoad =
    entry.sandbox === 'node-vm'
      ? `CodeCall vm.runtime 'node-vm' could not load ${specifier}, so codecall.execute runs no scripts. Set ` +
        "vm.runtime: 'interpreter' where a bundler leaves the package out, as Next.js does, or where there is no node:vm."
      : `CodeCall vm.runtime 'node-vm' could not load ${specifier}: it needs @enclave-vm/core 2.21.3 or later.`;
  let loading: Promise<NodeVmModule> | undefined;
  const load = (): Promise<NodeVmModule> => {
    // A load that failed is tried again by the next caller, as every run did before the preload.
    loading ??= Promise.resolve()
      .then(loadModule)
      .catch((error: unknown) => {
        loading = undefined;
        throw error;
      });
    return loading;
  };
  return {
    name: 'node-vm',
    preload(report?: (reason: string) => void): void {
      if (isCloudflareWorkersRuntime()) {
        report?.(UNAVAILABLE_IN_WORKERS);
        return;
      }
      if (entry.sandbox !== 'node-vm') return;
      const { runtime, deployment } = getRuntimeContext();
      if (runtime !== 'node' || deployment === 'serverless') {
        if (!entry.isInstalled()) report?.(cannotLoad);
        return;
      }
      setImmediate(() => void load().catch(() => report?.(cannotLoad))).unref();
    },
    async replaysCallTimes(): Promise<boolean> {
      return (
        !isCloudflareWorkersRuntime() && runFeaturesOf(await load().catch(() => undefined)).includes('replayed-calls')
      );
    },
    async createRunner(spec: CodeCallScriptRunSpec): Promise<CodeCallScriptRunner> {
      if (isCloudflareWorkersRuntime()) {
        throw new CodeCallRuntimeError('RUNTIME_UNAVAILABLE', 'node-vm', UNAVAILABLE_IN_WORKERS);
      }
      let module: NodeVmModule;
      try {
        module = await load();
      } catch {
        throw new CodeCallRuntimeError('RUNTIME_UNAVAILABLE', 'node-vm', cannotLoad);
      }
      if (typeof module?.Enclave !== 'function') {
        throw new CodeCallRuntimeError(
          'RUNTIME_UNAVAILABLE',
          'node-vm',
          `CodeCall vm.runtime 'node-vm' could not load ${specifier}: it exports no Enclave here.`,
        );
      }
      if (spec.review && module.REVIEW_ERROR_CODES === undefined) {
        throw new CodeCallRuntimeError(
          'RUNTIME_FEATURE_UNSUPPORTED',
          'node-vm',
          `CodeCall review needs ${specifier} 2.21 or later, which runs review hooks; the script was not run.`,
        );
      }
      if (spec.preloadReferences && module.REVIEW_ERROR_CODES === undefined) {
        throw new CodeCallRuntimeError(
          'RUNTIME_FEATURE_UNSUPPORTED',
          'node-vm',
          `CodeCall needs ${specifier} 2.21 or later to start a run with kept sidecar references; the script was not run.`,
        );
      }
      const sandboxAdapter =
        entry.sandbox === 'interpreter' ? interpreterSandboxOf(module, specifier, spec) : undefined;
      let enclave: Pick<Enclave, 'run' | 'dispose'>;
      try {
        enclave = createEnclave(module, {
          ...toEnclaveOptions(spec),
          ...(sandboxAdapter && pageOptionsOf(sandboxAdapter)),
        });
      } catch (error: unknown) {
        sandboxAdapter?.dispose();
        throw error;
      }
      const replays = spec.clock !== undefined;
      const features = runFeaturesOf(module);
      const replaysCallTimes = replays && features.includes('replayed-calls');
      const resumesAtPausedCall = replaysCallTimes && features.includes('replayed-calls-resume');
      const runOptions: EnclaveRunOptions = {
        ...runOptionsOf(spec),
        ...(replaysCallTimes && spec.replayedCalls && { replayedCalls: spec.replayedCalls }),
        ...(resumesAtPausedCall && spec.replayedCalls && { replayedCallsResumeAtMs: spec.replayedCallsResumeAtMs }),
      };
      return {
        run: (code) => enclave.run<unknown>(code, undefined, runOptions),
        dispose: () => {
          enclave.dispose();
          sandboxAdapter?.dispose();
        },
        replays,
        replaysCallTimes,
        reportsRefusals: features.includes('refused-call'),
      };
    },
  };
}
