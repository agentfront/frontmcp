// file: plugins/plugin-codecall/src/services/runtime/node-vm-enclave.types.ts

import type { CreateEnclaveOptions, Enclave, InterpreterAdapterOptions, SandboxAdapter } from '@enclave-vm/core';

/** The part of an Enclave entry point the `node-vm` runtime uses. */
export interface NodeVmModule {
  Enclave: new (options: CreateEnclaveOptions) => Pick<Enclave, 'run' | 'dispose'>;
  /** The adapter scripts run in where there is no `node:vm`: exported by every entry since Enclave 2.20. */
  InterpreterAdapter?: new (options?: InterpreterAdapterOptions) => SandboxAdapter;
  /** Exported since 2.21, whose `review` option runs its hooks and whose `run()` takes `preloadReferences`. */
  REVIEW_ERROR_CODES?: unknown;
  /** What `run()` takes and reports since Enclave 2.21.1: `replayed-calls`, `replayed-calls-resume`, `refused-call`. */
  ENCLAVE_RUN_FEATURES?: readonly string[];
}

/**
 * The Enclave entry point the `node-vm` runtime loads, chosen by the build through `#node-vm-enclave`:
 * the full barrel on Node, whose double VM runs on `node:vm`, or `@enclave-vm/core/browser` in a
 * browser build, which runs scripts in Enclave's interpreter.
 */
export interface NodeVmEnclaveEntry {
  readonly specifier: string;
  /** `'node-vm'`: Enclave's own double VM. `'interpreter'`: an `InterpreterAdapter` as the `sandboxAdapter`. */
  readonly sandbox: 'node-vm' | 'interpreter';
  /** Whether the package can be found, without loading it; true where that cannot be told. */
  isInstalled(): boolean;
  load(): Promise<NodeVmModule>;
}
