// file: plugins/plugin-codecall/src/services/runtime/browser-node-vm-enclave.ts
//
// `#node-vm-enclave` in a browser build: Enclave's browser entry, which imports no Node built-in and
// runs scripts in its interpreter (`InterpreterAdapter`). The literal specifier lets the page's
// bundler include it.

import type { NodeVmEnclaveEntry, NodeVmModule } from './node-vm-enclave.types';

export const nodeVmEnclave: NodeVmEnclaveEntry = {
  specifier: '@enclave-vm/core/browser',
  sandbox: 'interpreter',
  isInstalled: () => true,
  load: async () => (await import('@enclave-vm/core/browser')) as unknown as NodeVmModule,
};
