// file: plugins/plugin-skilled-openapi/src/sandbox-defaults.ts
//
// What the plugin gives Enclave for a script of `run_workflow`. Each sandbox is made with every one of these values, so
// the limits of a script are the ones here and in the README, whatever Enclave's own defaults are. None is an option of
// the plugin. CodeCall has a table of the same shape for its scripts (plugins/plugin-codecall/src/sandbox-defaults.ts).

import type { SecureProxyLevelConfig } from '@enclave-vm/browser';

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
  /** Enclave's security level in a page. */
  securityLevel: 'STANDARD',
  /** The language of a script, for the checks of the page's sandbox before anything parses it and after. */
  language: 'agentscript',
  /** What the check for unknown globals, in every sandbox, looks at before it parses a script, and what it reports. */
  globalsCheck: { preScan: 'standard', maxIssues: 100 },
  /** How long a script may run, its calls included. */
  timeoutMs: 8_000,
  /** How much longer a call in progress may take in a page. */
  toolCallGraceMs: 0,
  /** Calls a script may make. */
  maxToolCalls: 25,
  /** The most characters of JSON a script can return: room for what its 25 calls answer with the default response limit. */
  maxResultLength: 8 * MIB,
  /** How deep what a script returns may nest. */
  maxResultDepth: 20,
  /** Iterations each loop of a script may make in a page; the interpreter counts steps. */
  maxIterationsPerLoop: 10_000,
  /** What `repeat`, `padStart`, `padEnd`, `join` and `fill` may allocate in a page. */
  memoryLimitBytes: MIB,
  /** Calls a script may make in one second, and to one action, in a page. `maxToolCalls` is lower than both. */
  maxOperationsPerSecond: 100,
  rapidEnumerationThreshold: 30,
  /** A script has no console. */
  maxConsoleCalls: 0,
  maxConsoleOutputBytes: 0,
  /** The most the input of one call, or its answer, may take as JSON in the interpreter. */
  maxToolPayloadBytes: 5 * MIB,
  /** How much longer than a script the page waits for its frames, in ms; the plugin itself ends the script at `timeoutMs`. */
  parentTimeoutBufferMs: 1000,
  /** The properties a script cannot read on any value in a page. */
  secureProxy: SECURE_PROXY,
  /** Values (properties and list items) a script may return, by sandbox. */
  maxResultValues: { interpreter: 10_000, page: 500 },
  /** The interpreter's budgets: Node.js, Workers and a browser Web Worker. */
  interpreter: {
    maxSteps: 2_000_000,
    maxCallDepth: 256,
    maxPendingCalls: 4096,
    maxAllocationBytes: 64 * MIB,
  },
} as const;
