/**
 * E2E: the installer and the runner `frontmcp build --target node` writes pass the config's native addons to npm, and
 * print its Node.js range, as written.
 */
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

import { chmod, cp, mkdtemp, readFile, rm, writeFile } from '@frontmcp/utils';

import { getFixtureDir, runFrontmcpCli } from './helpers/exec-cli';

// The scratch projects live inside this app so `node_modules` resolves upward to the repo root.
const SCRATCH_ROOT = path.resolve(__dirname, '..');
const APP_NAME = 'scripts-demo';
const TIMEOUT = 120_000;

const posixDescribe = process.platform === 'win32' ? describe.skip : describe;

posixDescribe('build --target node generated scripts', () => {
  let scratch: string;
  let home: string;

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(SCRATCH_ROOT, '.scratch-generated-scripts-'));
    home = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-generated-scripts-home-'));
  });

  afterAll(async () => {
    await rm(scratch, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  /** Builds a fresh project with `extraConfig` merged into its config; returns its dist/node directory. */
  async function buildNode(label: string, extraConfig: string): Promise<string> {
    const projectDir = await mkdtemp(path.join(scratch, `${label}-`));
    await cp(path.join(getFixtureDir(), 'src'), path.join(projectDir, 'src'), { recursive: true });
    await writeFile(
      path.join(projectDir, 'frontmcp.config.js'),
      `module.exports = {
  name: '${APP_NAME}',
  version: '1.0.0',
  entry: './src/main.ts',
  deployments: [{ target: 'node' }],
  ${extraConfig}
};\n`,
    );
    const { exitCode, stdout, stderr } = runFrontmcpCli(['build', '--target', 'node'], undefined, projectDir, TIMEOUT);
    if (exitCode !== 0) throw new Error(`The build failed:\n${stdout}${stderr}`);
    return path.join(projectDir, 'dist', 'node');
  }

  it(
    'the installer passes each native addon to npm unchanged',
    async () => {
      const addons = ['better-sqlite3', '@scope/addon@$ADDON_TAG'];
      const distDir = await buildNode(
        'addons',
        `build: { dependencies: { nativeAddons: ${JSON.stringify(addons)} } },`,
      );
      // A stand-in npm first on PATH records the arguments of `npm install`.
      const binDir = await mkdtemp(path.join(scratch, 'npm-bin-'));
      const argsLog = path.join(binDir, 'npm-args.log');
      await writeFile(
        path.join(binDir, 'npm'),
        `#!/bin/sh\n[ "$1" = install ] || exit 0\nfor arg in "$@"; do printf '%s\\n' "$arg"; done > "${argsLog}"\n`,
      );
      await chmod(path.join(binDir, 'npm'), 0o755);

      const run = spawnSync('bash', [path.join(distDir, `install-${APP_NAME}.sh`), '--yes'], {
        env: {
          ...process.env,
          HOME: home,
          PATH: `${binDir}${path.delimiter}${process.env['PATH']}`,
          ADDON_TAG: 'next',
        },
        encoding: 'utf-8',
        timeout: 30_000,
      });

      expect(run.status).toBe(0);
      expect((await readFile(argsLog)).split('\n').filter(Boolean)).toEqual([
        'install',
        '--save',
        '--silent',
        '--',
        ...addons,
      ]);
    },
    TIMEOUT,
  );

  it(
    'the runner prints the configured Node.js range as written when Node.js is too old',
    async () => {
      const distDir = await buildNode('node-range', `nodeVersion: '>=999 $NODE_HINT',`);

      const run = spawnSync(path.join(distDir, APP_NAME), [], {
        env: { ...process.env, HOME: home, NODE_HINT: 'from-env' },
        encoding: 'utf-8',
        timeout: 30_000,
      });

      expect(run.status).not.toBe(0);
      expect(run.stdout).toContain('Error: Node.js >=999 _NODE_HINT required');
      expect(run.stdout).not.toContain('from-env');
    },
    TIMEOUT,
  );
});
