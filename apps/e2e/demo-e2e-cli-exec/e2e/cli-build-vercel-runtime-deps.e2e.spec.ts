/**
 * E2E: `frontmcp build --target vercel` installs the runtime dependencies the project's package.json declares into the
 * Vercel function, from a registry on 127.0.0.1. A version that is not a registry range or tag is left out with a
 * warning and starts no npm run; a failed install fails the build with npm's error (BC2-172).
 */
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import * as path from 'node:path';

import {
  bytesToHex,
  chmod,
  cp,
  fileExists,
  mkdir,
  mkdtemp,
  readFile,
  readFileBuffer,
  rm,
  sha1,
  writeFile,
} from '@frontmcp/utils';

import { getFixtureDir, runFrontmcpCliAsync, type CliResult } from './helpers/exec-cli';

// The scratch projects live inside this app so `node_modules` resolves upward to the repo root.
const SCRATCH_ROOT = path.resolve(__dirname, '..');
const PACKAGE = 'openai';
const SERVED_VERSIONS = ['5.0.0', '5.1.0'];
const TIMEOUT = 180_000;

let scratch: string;
let server: Server;
let registryUrl: string;
const registryRequests: string[] = [];

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(value));
}

/** A registry that serves a stand-in `openai` package at each of SERVED_VERSIONS. */
async function startRegistry(): Promise<void> {
  const tarballs = new Map<string, { file: string; data: Buffer; shasum: string }>();
  for (const version of SERVED_VERSIONS) {
    const srcDir = path.join(scratch, `pkg-${version}`);
    await writeJson(path.join(srcDir, 'package.json'), { name: PACKAGE, version, main: 'index.js' });
    await writeFile(path.join(srcDir, 'index.js'), `module.exports = ${JSON.stringify(version)};\n`);
    // Node refuses to spawn a .cmd without a shell; the relative destination keeps spaces out of the command line.
    const file = execFileSync(
      process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['pack', '--silent', '--pack-destination', '..'],
      { cwd: srcDir, shell: process.platform === 'win32' },
    )
      .toString()
      .trim();
    const data = await readFileBuffer(path.join(scratch, file));
    tarballs.set(version, { file, data, shasum: bytesToHex(sha1(data)) });
  }

  server = createServer((req, res) => {
    registryRequests.push(req.url ?? '');
    if (req.url === `/${PACKAGE}`) {
      const versions = Object.fromEntries(
        [...tarballs].map(([version, tarball]) => [
          version,
          {
            name: PACKAGE,
            version,
            dist: { tarball: `${registryUrl}${PACKAGE}/-/${tarball.file}`, shasum: tarball.shasum },
          },
        ]),
      );
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ name: PACKAGE, 'dist-tags': { latest: SERVED_VERSIONS.at(-1) }, versions }));
      return;
    }
    const tarball = [...tarballs.values()].find((t) => req.url === `/${PACKAGE}/-/${t.file}`);
    if (tarball) {
      res.end(tarball.data);
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no registry port');
  registryUrl = `http://127.0.0.1:${address.port}/`;
}

interface VercelBuild {
  result: CliResult;
  output: string;
  funcDir: string;
}

/** Builds a fresh project for --target vercel whose package.json declares `openai` at `version`. */
async function buildVercel(
  label: string,
  version: string,
  extraEnv: Record<string, string> = {},
): Promise<VercelBuild> {
  const projectDir = await mkdtemp(path.join(scratch, `${label}-`));
  await cp(path.join(getFixtureDir(), 'src'), path.join(projectDir, 'src'), { recursive: true });
  await writeFile(
    path.join(projectDir, 'frontmcp.config.js'),
    `module.exports = {
  name: 'vercel-deps-demo',
  version: '1.0.0',
  entry: './src/main.ts',
  deployments: [{ target: 'vercel' }],
};\n`,
  );
  await writeJson(path.join(projectDir, 'package.json'), {
    name: 'vercel-deps-demo',
    version: '1.0.0',
    private: true,
    dependencies: { [PACKAGE]: version },
  });
  registryRequests.length = 0;
  const result = await runFrontmcpCliAsync(['build', '--target', 'vercel'], projectDir, TIMEOUT, {
    npm_config_registry: registryUrl,
    npm_config_cache: path.join(projectDir, '.npm-cache'),
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    ...extraEnv,
  });
  return {
    result,
    output: `${result.stdout}\n${result.stderr}`,
    funcDir: path.join(projectDir, '.vercel', 'output', 'functions', 'index.func'),
  };
}

async function installedVersion(funcDir: string): Promise<string | undefined> {
  const manifest = path.join(funcDir, 'node_modules', PACKAGE, 'package.json');
  if (!(await fileExists(manifest))) return undefined;
  return (JSON.parse(await readFile(manifest)) as { version: string }).version;
}

describe('build --target vercel runtime dependencies', () => {
  beforeAll(async () => {
    scratch = await mkdtemp(path.join(SCRATCH_ROOT, '.scratch-vercel-deps-'));
    await startRegistry();
  }, TIMEOUT);

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });

  it(
    'installs a dependency declared with a range that has spaces and comparison signs',
    async () => {
      const { result, output, funcDir } = await buildVercel('range', '>=5.0.0 <6.0.0');

      expect(result.exitCode).toBe(0);
      expect(await installedVersion(funcDir)).toBe('5.1.0');
      expect(await fileExists(path.join(funcDir, '.vc-config.json'))).toBe(true);
      expect(output).not.toContain('Could not install');
    },
    TIMEOUT,
  );

  (process.platform === 'win32' ? it.skip : it)(
    'passes a range with spaces and comparison signs to npm as one argument',
    async () => {
      // A stand-in npm first on PATH records the arguments of each run, one run per line.
      const binDir = await mkdtemp(path.join(scratch, 'npm-bin-'));
      const argsLog = path.join(binDir, 'npm-args.log');
      await writeFile(
        path.join(binDir, 'npm'),
        `#!/bin/sh\n{ for arg in "$@"; do printf '%s\\037' "$arg"; done; printf '\\n'; } >> "${argsLog}"\n`,
      );
      await chmod(path.join(binDir, 'npm'), 0o755);

      const { result, funcDir } = await buildVercel('argv', '>=5.0.0 <6.0.0', {
        PATH: `${binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
      });

      expect(result.exitCode).toBe(0);
      const installs = (await readFile(argsLog))
        .split('\n')
        .map((line) => line.split('\x1f').slice(0, -1))
        .filter((args) => args[0] === 'install');
      expect(installs).toEqual([['install', '--omit=dev', '--', `${PACKAGE}@>=5.0.0 <6.0.0`]]);
      expect(await fileExists(path.join(funcDir, '=5.0.0'))).toBe(false);
    },
    TIMEOUT,
  );

  it(
    'installs a dependency declared with an exact version',
    async () => {
      const { result, funcDir } = await buildVercel('exact', '5.0.0');

      expect(result.exitCode).toBe(0);
      expect(await installedVersion(funcDir)).toBe('5.0.0');
    },
    TIMEOUT,
  );

  it(
    'leaves out a version that is not a registry range or tag, with a warning, and runs no npm install',
    async () => {
      const { result, output, funcDir } = await buildVercel('catalog', 'catalog:');

      expect(result.exitCode).toBe(0);
      expect(output).toContain(`Not installing ${PACKAGE} in the function`);
      expect(await fileExists(path.join(funcDir, 'package.json'))).toBe(false);
      expect(await installedVersion(funcDir)).toBeUndefined();
      expect(registryRequests).toEqual([]);
      expect(await fileExists(path.join(funcDir, '.vc-config.json'))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'fails the build with the npm error when the version does not exist',
    async () => {
      const { result, output, funcDir } = await buildVercel('missing', '9.9.9');

      expect(result.exitCode).not.toBe(0);
      expect(output).toContain(`Could not install ${PACKAGE}@9.9.9 in the Vercel function (BC2-172)`);
      expect(output).toMatch(/npm (error|ERR!)/);
      expect(await installedVersion(funcDir)).toBeUndefined();
    },
    TIMEOUT,
  );
});
