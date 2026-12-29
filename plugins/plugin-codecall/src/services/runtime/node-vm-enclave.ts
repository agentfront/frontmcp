// file: plugins/plugin-codecall/src/services/runtime/node-vm-enclave.ts
//
// `#node-vm-enclave` on Node (and every build without the `browser` condition): the full
// `@enclave-vm/core` barrel, whose double VM runs on `node:vm`. It depends on `node:vm` and
// `node:worker_threads`, which Cloudflare Workers provide only as non-functional `nodejs_compat`
// stubs, so it is loaded through a specifier bundlers cannot follow and no Worker bundle contains it.

import type { NodeVmEnclaveEntry, NodeVmModule } from './node-vm-enclave.types';

const NODE_VM_PACKAGE = '@enclave-vm/core';

/**
 * Load a module whose specifier is passed in at run time. Bundlers (esbuild, wrangler, rspack) only
 * follow a literal specifier, so this keeps the module out of every bundle built from CodeCall.
 *
 * CommonJS `require` first: it is what Node's CommonJS build and Jest's module registry load, and a
 * native `import()` fails inside Jest without its VM-modules flag. An ES module build has no
 * `require` (a bundler's stand-in throws), so it falls back to `import()`.
 */
async function importAtRuntime(specifier: string): Promise<unknown> {
  if (typeof require === 'function') {
    try {
      return require(specifier) as unknown;
    } catch {
      // No CommonJS loader for it here: try the ES module loader.
    }
  }
  return import(specifier);
}

/** A bundler that follows only literal specifiers (Next.js) puts a call that throws in place of this `require`. */
function canResolve(specifier: string): boolean {
  if (typeof require !== 'function' || typeof require.resolve !== 'function') return true;
  try {
    require.resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

export const nodeVmEnclave: NodeVmEnclaveEntry = {
  specifier: NODE_VM_PACKAGE,
  sandbox: 'node-vm',
  isInstalled: () => canResolve(NODE_VM_PACKAGE),
  load: async () => (await importAtRuntime(NODE_VM_PACKAGE)) as NodeVmModule,
};
