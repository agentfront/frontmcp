// file: libs/plugins/src/codecall/providers/code-call.config.ts

import { BaseConfig, Provider, ProviderScope } from '@frontmcp/sdk';
import { getRuntimeContext } from '@frontmcp/utils';

import { nodeVmEnclave } from '#node-vm-enclave';

import { type ResolvedCodeCallVmOptions } from '../codecall.symbol';
import {
  codeCallPluginOptionsSchema,
  DEFAULT_VM_RUNTIME,
  INTERPRETER_BUDGET_LIMITS,
  type CodeCallPluginOptions,
  type CodeCallSidecarOptions,
  type CodeCallVmOptions,
  type CodeCallVmPreset,
  type CodeCallVmRuntime,
} from '../codecall.types';
import { SANDBOX_DEFAULTS, sidecarLimitsOf } from '../sandbox-defaults';
import { unhandledRejectionsMode } from './unhandled-rejections';

/**
 * CodeCall configuration provider with convict-like API
 * Extends BaseConfig to provide type-safe dotted path access
 *
 * @example
 * // Get values with dotted path notation
 * config.get('vm.preset') // returns 'secure'
 * config.get('embedding.strategy') // returns 'tfidf'
 * config.get('directCalls.enabled') // returns true
 *
 * // Get with default value
 * config.get('vm.timeoutMs', 5000) // returns value or 5000
 *
 * // Get entire sections
 * config.getSection('vm') // returns entire vm config
 * config.getAll() // returns complete config
 *
 * // Require values (throws if undefined)
 * config.getOrThrow('mode') // throws if undefined
 * config.getRequired('topK') // same as getOrThrow
 */
@Provider({
  name: 'codecall:config',
  description: 'CodeCall plugin configuration with validated defaults',
  scope: ProviderScope.GLOBAL,
})
export default class CodeCallConfig extends BaseConfig<
  CodeCallPluginOptions & { resolvedVm: ResolvedCodeCallVmOptions }
> {
  constructor(options: Partial<CodeCallPluginOptions> = {}) {
    // Parse and validate options with Zod schema to apply all defaults
    const parsedConfig = codeCallPluginOptionsSchema.parse(options);

    // A runtime the server names must be one this deployment can run.
    if (parsedConfig.vm.runtime !== undefined) {
      assertVmRuntimeAvailable(parsedConfig.vm.runtime, getRuntimeContext().target);
    }

    // Resolve VM options with preset defaults
    const resolvedVm = resolveVmOptions(parsedConfig.vm);

    // Named or not, the runtime must be one this process goes on with, whatever a script leaves behind.
    if (resolvedVm.runtime === 'node-vm' && nodeVmEnclave.sandbox === 'node-vm') {
      assertProcessOutlivesRejections(unhandledRejectionsMode());
    }

    super({ ...parsedConfig, resolvedVm });
  }
}

/**
 * Enclave's security level for every CodeCall script, whatever the runtime and preset; not configurable. Presets
 * set CodeCall's own syntax policy and limits on top of it, and nothing in the options turns Enclave's validation or
 * transformation off.
 */
export const CODECALL_ENCLAVE_SECURITY_LEVEL = SANDBOX_DEFAULTS.securityLevel;

/**
 * The runtimes this version of CodeCall runs scripts in. A server that names another one in `vm.runtime` is refused
 * when the plugin starts, rather than having its scripts run somewhere it did not choose.
 */
export const AVAILABLE_VM_RUNTIMES: readonly CodeCallVmRuntime[] = ['node-vm', 'interpreter'];

/**
 * Why scripts can't run in `runtime` in a deployment built for `buildTarget` (`getRuntimeContext().target`, which
 * `frontmcp build --target` records), or `undefined` when they can.
 */
export function vmRuntimeUnavailableReason(runtime: CodeCallVmRuntime, buildTarget: string): string | undefined {
  if (!AVAILABLE_VM_RUNTIMES.includes(runtime)) {
    return `CodeCall vm.runtime '${runtime}' is not available in this version of @frontmcp/plugin-codecall (available: ${AVAILABLE_VM_RUNTIMES.map((name) => `'${name}'`).join(', ')})`;
  }
  if (runtime === 'node-vm' && buildTarget === 'cloudflare') {
    const instead = AVAILABLE_VM_RUNTIMES.includes('interpreter')
      ? "use vm.runtime 'interpreter'"
      : 'this version of @frontmcp/plugin-codecall cannot run scripts in a Worker';
    return `CodeCall vm.runtime 'node-vm' needs Node's vm module, which Cloudflare Workers do not provide (nodejs_compat only stubs it): ${instead}`;
  }
  return undefined;
}

/** Throws when scripts can't run in `runtime` in a deployment built for `buildTarget`. */
export function assertVmRuntimeAvailable(runtime: CodeCallVmRuntime, buildTarget: string): void {
  const reason = vmRuntimeUnavailableReason(runtime, buildTarget);
  if (reason !== undefined) throw new CodeCallVmRuntimeUnavailableError(reason);
}

/**
 * Throws when Node, in this `--unhandled-rejections` mode, ends the process at a promise a `'node-vm'` script left
 * rejected: in `strict` it raises the error without asking anyone. In its other modes the sandbox answers for them.
 */
export function assertProcessOutlivesRejections(mode: string | undefined): void {
  if (mode !== 'strict') return;
  throw new CodeCallVmRuntimeUnavailableError(
    "CodeCall vm.runtime 'node-vm' does not run with Node's --unhandled-rejections=strict, which ends the process at a " +
      'promise a script does not await. Start Node without the flag (its default mode, throw, is fine; look in ' +
      "NODE_OPTIONS and in a Node configuration file too), or set vm.runtime: 'interpreter'.",
  );
}

/**
 * Thrown when the plugin starts with a `vm.runtime` the deployment, or the process it runs in, can't run scripts in. A
 * startup error, like the options schema's own refusals: no MCP client ever receives it.
 */
export class CodeCallVmRuntimeUnavailableError extends Error {
  readonly code = 'CODECALL_VM_RUNTIME_UNAVAILABLE';

  constructor(message: string) {
    super(message);
    this.name = 'CodeCallVmRuntimeUnavailableError';
  }
}

/** Iterations the sandbox allows each loop of a script; not configurable. */
export const MAX_ITERATIONS_PER_LOOP = SANDBOX_DEFAULTS.maxIterationsPerLoop;

/** Tool calls a script may make: `vm.maxToolCalls`, else the preset's. */
export function maxToolCallsOf(vmOptions: ResolvedCodeCallVmOptions): number {
  return vmOptions.maxToolCalls;
}

/** Calls to one tool a script may make within about 2 seconds: `vm.rapidEnumerationThreshold`, else 30. */
export function rapidEnumerationThresholdOf(vmOptions: ResolvedCodeCallVmOptions): number {
  return vmOptions.rapidEnumerationThreshold ?? SANDBOX_DEFAULTS.rapidEnumerationThreshold;
}

/** The UTF-8 bytes from which the sidecar keeps a string out of the sandbox: `sidecar.extractionThreshold`, else 1 MiB. */
export function extractionThresholdOf(sidecar: CodeCallSidecarOptions): number {
  return sidecarLimitsOf(sidecar).extractionThreshold;
}

// ---- VM Options Resolution ----

/** What a preset sets: the limits and syntax policy, never the runtime or the interpreter's budgets. */
type PresetDefaults = Omit<
  ResolvedCodeCallVmOptions,
  'runtime' | 'maxInterpreterSteps' | 'memoryLimitBytes' | 'maxCallDepth' | 'maxPendingCalls'
>;

/**
 * The `vm` options with every default applied. Expects options the schema has parsed, which refuses the
 * contradictions (an interpreter budget other than `memoryLimitBytes` with `'node-vm'`).
 */
export function resolveVmOptions(vmOptions?: CodeCallVmOptions): ResolvedCodeCallVmOptions {
  const preset: CodeCallVmPreset = vmOptions?.preset ?? 'secure';

  const base = presetDefaults(preset);
  const runtime = vmOptions?.runtime ?? DEFAULT_VM_RUNTIME;
  const memoryLimitBytes =
    vmOptions?.memoryLimitBytes ??
    (runtime === 'interpreter' ? INTERPRETER_BUDGET_LIMITS.memoryLimitBytes.default : undefined);

  return {
    preset,
    runtime,
    timeoutMs: vmOptions?.timeoutMs ?? base.timeoutMs,
    allowLoops: vmOptions?.allowLoops ?? base.allowLoops,
    maxToolCalls: vmOptions?.maxToolCalls ?? base.maxToolCalls,
    maxInterpreterSteps: vmOptions?.maxInterpreterSteps ?? INTERPRETER_BUDGET_LIMITS.maxInterpreterSteps.default,
    ...(memoryLimitBytes !== undefined && { memoryLimitBytes }),
    maxCallDepth: vmOptions?.maxCallDepth ?? INTERPRETER_BUDGET_LIMITS.maxCallDepth.default,
    maxPendingCalls: vmOptions?.maxPendingCalls ?? INTERPRETER_BUDGET_LIMITS.maxPendingCalls.default,
    disabledBuiltins: vmOptions?.disabledBuiltins ?? base.disabledBuiltins,
    disabledGlobals: vmOptions?.disabledGlobals ?? base.disabledGlobals,
    // Scripts get console only from an explicit `vm.allowConsole: true`, never from a preset.
    allowConsole: vmOptions?.allowConsole === true,
    maxSanitizeDepth: vmOptions?.maxSanitizeDepth ?? base.maxSanitizeDepth,
    maxSanitizeProperties: vmOptions?.maxSanitizeProperties ?? base.maxSanitizeProperties,
    ...(vmOptions?.rapidEnumerationThreshold !== undefined && {
      rapidEnumerationThreshold: vmOptions.rapidEnumerationThreshold,
    }),
    ...(vmOptions?.rapidEnumerationOverrides !== undefined && {
      rapidEnumerationOverrides: vmOptions.rapidEnumerationOverrides,
    }),
  };
}

function presetDefaults(preset: CodeCallVmPreset): PresetDefaults {
  switch (preset) {
    case 'locked_down':
      return {
        preset,
        timeoutMs: 2000,
        allowLoops: false,
        allowConsole: false,
        maxToolCalls: 2000,
        disabledBuiltins: ['eval', 'Function', 'AsyncFunction'],
        disabledGlobals: [
          'require',
          'process',
          'fetch',
          'setTimeout',
          'setInterval',
          'setImmediate',
          'global',
          'globalThis',
        ],
        maxSanitizeDepth: 10,
        maxSanitizeProperties: 1000,
      };

    case 'balanced':
      return {
        preset,
        timeoutMs: 5000,
        allowLoops: true,
        allowConsole: false,
        maxToolCalls: 10000,
        disabledBuiltins: ['eval', 'Function', 'AsyncFunction'],
        disabledGlobals: ['require', 'process', 'fetch'],
        maxSanitizeDepth: 50,
        maxSanitizeProperties: 5000,
      };

    case 'experimental':
      return {
        preset,
        timeoutMs: 10000,
        allowLoops: true,
        allowConsole: false,
        maxToolCalls: 20000,
        disabledBuiltins: ['eval', 'Function', 'AsyncFunction'],
        disabledGlobals: ['require', 'process'],
        maxSanitizeDepth: 100,
        maxSanitizeProperties: 20000,
      };

    case 'secure':
    default:
      return {
        preset: 'secure',
        timeoutMs: 3500,
        allowLoops: false,
        allowConsole: false,
        maxToolCalls: 5000,
        disabledBuiltins: ['eval', 'Function', 'AsyncFunction'],
        disabledGlobals: [
          'require',
          'process',
          'fetch',
          'setTimeout',
          'setInterval',
          'setImmediate',
          'global',
          'globalThis',
        ],
        maxSanitizeDepth: 50,
        maxSanitizeProperties: 2000,
      };
  }
}
