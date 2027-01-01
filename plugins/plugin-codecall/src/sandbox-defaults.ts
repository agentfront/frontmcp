// file: plugins/plugin-codecall/src/sandbox-defaults.ts
//
// What CodeCall gives Enclave where the server's options set nothing. The runtimes pass every one of these values
// themselves, so the limits of a script are the ones here and in the README, whatever Enclave's own defaults are.
// The presets' limits (`vm.timeoutMs`, `vm.maxToolCalls`, ...) are in ./providers/code-call.config.

import type { ReferenceSidecarOptions, SecureProxyLevelConfig } from '@enclave-vm/core';

import type { CodeCallSidecarOptions } from './codecall.types';

const KIB = 1024;
const MIB = 1024 * KIB;

const SECURE_PROXY: Readonly<SecureProxyLevelConfig> = {
  blockConstructor: true,
  blockPrototype: true,
  blockLegacyAccessors: true,
  proxyMaxDepth: 15,
  throwOnBlocked: true,
};

export const SANDBOX_DEFAULTS = {
  /** Enclave's security level for every script; not configurable. */
  securityLevel: 'STANDARD',
  /** The language of every script, for its checks before anything parses it and after; not configurable. */
  language: 'agentscript',
  /** Iterations each loop of a script may make; not configurable. */
  maxIterationsPerLoop: 10_000,
  /** `vm.memoryLimitBytes` */
  memoryLimitBytes: MIB,
  /** `vm.rapidEnumerationThreshold` */
  rapidEnumerationThreshold: 30,
  /** Tool and host-function calls a script may make in one second; not configurable, and not applied in a page. */
  maxOperationsPerSecond: 100,
  /** Host-function calls (`getTool`, `mcpLog`, `mcpNotify`) a script may make for each of its `vm.maxToolCalls`. */
  hostFunctionCallsPerToolCall: 10,
  /** Console calls a script may make, and the UTF-8 bytes they may write, with `vm.allowConsole: true`. */
  maxConsoleCalls: 1000,
  maxConsoleOutputBytes: MIB,
  /** The most one tool call's arguments, or its result, may take as JSON on their way in and out of the sandbox. */
  maxToolPayloadBytes: 5 * MIB,
  /** How much longer than a script the realm around it may run, in ms, to report the script's timeout. */
  parentTimeoutBufferMs: 1000,
  /** The properties a script cannot read on any value, and how deep values are guarded. */
  secureProxy: SECURE_PROXY,
  /** The interpreter's budgets for a `'node-vm'` script in a browser build, where `vm` cannot set them. */
  pageInterpreter: {
    maxSteps: 5_000_000,
    maxCallDepth: 256,
    maxPendingCalls: 4096,
    maxAllocationBytes: 64 * MIB,
  },
  /** `review.timeoutMs` */
  reviewTimeoutMs: 30_000,
  /** `review.provider.timeoutMs`, and how long `review.reviewer` may take. */
  reviewerTimeoutMs: 20_000,
  /** How many decisions of the server's reviewers are kept by the script's digest, and for how long. */
  reviewerCache: { maxEntries: 1000, ttlMs: 5 * 60 * 1000 },
  /** `review.provider.baseUrl` */
  reviewProviderBaseUrl: 'https://api.openai.com/v1',
  /** `sidecar` */
  sidecar: {
    maxTotalSize: 16 * MIB,
    maxReferenceSize: 4 * MIB,
    // Below it a script reads the text; from it on it holds a reference, whose own text says nothing about the string
    extractionThreshold: MIB,
    maxResolvedSize: 8 * MIB,
    allowComposites: false,
    /** Large strings one script may hold; not configurable. */
    maxReferenceCount: 500,
  },
} as const;

/** Every setting of Enclave's sidecar. */
export type SidecarLimits = Required<Omit<ReferenceSidecarOptions, 'enabled'>>;

/**
 * The sidecar's limits: the server's, else the defaults. A default is lowered to the server's own limit above it, so
 * lowering `maxTotalSize` alone lowers what one reference may hold too.
 */
export function sidecarLimitsOf(sidecar: Partial<CodeCallSidecarOptions>): SidecarLimits {
  const defaults = SANDBOX_DEFAULTS.sidecar;
  const maxTotalSize = sidecar.maxTotalSize ?? defaults.maxTotalSize;
  const maxReferenceSize = sidecar.maxReferenceSize ?? Math.min(defaults.maxReferenceSize, maxTotalSize);
  return {
    maxTotalSize,
    maxReferenceSize,
    extractionThreshold: sidecar.extractionThreshold ?? Math.min(defaults.extractionThreshold, maxReferenceSize),
    maxResolvedSize: sidecar.maxResolvedSize ?? defaults.maxResolvedSize,
    // Each stored string once as it is, and once more inside a joined one
    maxTotalResolvedSize: 2 * maxTotalSize,
    allowComposites: sidecar.allowComposites ?? defaults.allowComposites,
    maxReferenceCount: defaults.maxReferenceCount,
  };
}
