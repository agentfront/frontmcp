/**
 * dist/zod.js loads a locale other than English on first use. A server bundled with rspack (what `frontmcp build`
 * uses) or esbuild must still find it: the bundle carries every locale, and the bundled server runs without the zod
 * package next to it.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildZod } = require('../../esbuild.zod') as { buildZod: (outdir: string) => Promise<void> };

const SERVER = `const z = require('./zod.js');
z.config(z.locales.fr());
process.stdout.write(z.string().safeParse(1).error.issues[0].message);`;

async function bundleWithRspack(entry: string, outdir: string): Promise<string> {
  const { rspack } = await import('@rspack/core');
  await new Promise<void>((resolve, reject) =>
    rspack({
      mode: 'production',
      target: 'node',
      entry,
      output: { path: outdir, filename: 'server.js', library: { type: 'commonjs2' } },
      optimization: { minimize: false },
    }).run((error, stats) => (error || stats?.hasErrors() ? reject(error ?? new Error(stats?.toString())) : resolve())),
  );
  return join(outdir, 'server.js');
}

async function bundleWithEsbuild(entry: string, outdir: string): Promise<string> {
  const esbuild = await import('esbuild');
  const outfile = join(outdir, 'server.js');
  await esbuild.build({ entryPoints: [entry], outfile, bundle: true, platform: 'node', logLevel: 'silent' });
  return outfile;
}

describe('dist/zod.js in a bundled server', () => {
  // Inside the package, so zod resolves from the workspace's node_modules while bundling
  const source = join(__dirname, '..', '..', `.bundle-test-${process.pid}`);
  let out: string;

  beforeAll(async () => {
    mkdirSync(source, { recursive: true });
    await buildZod(source);
    writeFileSync(join(source, 'server.js'), SERVER);
  }, 60_000);

  beforeEach(() => {
    out = mkdtempSync(join(tmpdir(), 'lazy-zod-bundle-'));
  });

  afterEach(() => rmSync(out, { recursive: true, force: true }));

  afterAll(() => rmSync(source, { recursive: true, force: true }));

  it.each([
    ['rspack', bundleWithRspack],
    ['esbuild', bundleWithEsbuild],
  ])(
    'loads a locale on demand after %s bundles it',
    async (_, bundle) => {
      const server = await bundle(join(source, 'server.js'), out);

      expect(execFileSync(process.execPath, [server], { cwd: out, encoding: 'utf8' })).toBe(
        'Entrée invalide : chaîne de caractères attendu, nombre reçu',
      );
    },
    120_000,
  );
});
