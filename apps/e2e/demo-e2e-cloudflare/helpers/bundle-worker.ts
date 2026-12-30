/**
 * A Worker's script as wrangler bundles it, from the source of this repository, for a test that runs it in Miniflare on
 * 127.0.0.1. The Node modules that the runtime does not have are empty in the bundle; no test may reach one.
 */
import { builtinModules } from 'node:module';
import { join } from 'node:path';

import { build, type Plugin } from 'esbuild';

/** The Node modules the runtime has with `nodejs_compat` at compatibility date 2024-09-23 and later. */
const OF_THE_RUNTIME = new Set(
  'assert async_hooks buffer crypto diagnostics_channel dns events net path process querystring stream string_decoder timers tls url util zlib'.split(
    ' ',
  ),
);

const nodeModules: Plugin = {
  name: 'node-modules',
  setup(build) {
    const names = builtinModules.filter((name) => !name.startsWith('_')).join('|');
    build.onResolve({ filter: new RegExp(`^(node:)?(${names})$`) }, ({ path, kind }) => {
      const name = path.replace(/^node:/, '');
      if (!OF_THE_RUNTIME.has(name.split('/')[0])) return { path: name, namespace: 'missing' };
      if (kind === 'require-call') return { path: `node:${name}`, namespace: 'required' };
      return { path: `node:${name}`, external: true };
    });
    build.onLoad({ filter: /.*/, namespace: 'missing' }, () => ({ contents: 'module.exports = {};', loader: 'js' }));
    build.onLoad({ filter: /.*/, namespace: 'required' }, ({ path }) => ({
      contents: `import value from '${path}'; module.exports = value;`,
      loader: 'js',
    }));
  },
};

export async function bundleWorker(entry: string): Promise<string> {
  const { outputFiles } = await build({
    stdin: { contents: entry, resolveDir: join(__dirname, '../../../../libs/sdk'), loader: 'ts' },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    mainFields: ['browser', 'module', 'main'],
    conditions: ['workerd', 'worker', 'browser', 'development'],
    external: ['cloudflare:*'],
    plugins: [nodeModules],
    define: { 'process.env.NODE_ENV': '"production"' },
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    logLevel: 'silent',
  });
  return outputFiles[0].text;
}
