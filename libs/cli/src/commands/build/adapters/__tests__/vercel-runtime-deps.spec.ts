import { EventEmitter } from 'events';
import * as os from 'os';
import * as path from 'path';

import { chmod, fileExists, mkdir, mkdtemp, readFile, rm, writeFile } from '@frontmcp/utils';

import { packageManagerCommand, spawnTool, type ToolCommand } from '../../../../shared/tool-command';
import { runtimeDependencySpecs, vercelAdapter } from '../vercel';

jest.mock('../../../../shared/tool-command', () => {
  const actual = jest.requireActual('../../../../shared/tool-command');
  return { ...actual, spawnTool: jest.fn(actual.spawnTool) };
});

const spawnToolMock = spawnTool as jest.MockedFunction<typeof spawnTool>;
const RUNTIME_DEPS = ['esbuild', '@swc/core', 'openai', '@anthropic-ai/sdk'];

/** A child process that writes `stderr` and exits with `code`, or emits `error`. */
function fakeChild(outcome: { code?: number; stderr?: string; error?: Error }): ReturnType<typeof spawnTool> {
  const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter };
  child.stderr = new EventEmitter();
  setImmediate(() => {
    if (outcome.error) {
      child.emit('error', outcome.error);
      return;
    }
    if (outcome.stderr) child.stderr.emit('data', Buffer.from(outcome.stderr));
    child.emit('close', outcome.code ?? 0);
  });
  return child as unknown as ReturnType<typeof spawnTool>;
}

describe('vercel adapter runtime dependencies', () => {
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    spawnToolMock.mockClear();
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  const logged = () => logSpy.mock.calls.map((call) => String(call[0])).join('\n');

  describe('runtimeDependencySpecs', () => {
    it('keeps registry versions, ranges and tags in runtime-dependency order', () => {
      const specs = runtimeDependencySpecs(RUNTIME_DEPS, {
        openai: 'latest',
        esbuild: '^0.28.1',
        '@anthropic-ai/sdk': '>=0.30.0 <1.0.0',
        '@swc/core': '1.7.26',
      });

      expect(specs).toEqual(['esbuild@^0.28.1', '@swc/core@1.7.26', 'openai@latest', '@anthropic-ai/sdk@>=0.30.0 <1.0.0']);
      expect(logSpy).not.toHaveBeenCalled();
    });

    it('leaves out dependencies the project does not declare, without a warning', () => {
      expect(runtimeDependencySpecs(RUNTIME_DEPS, { react: '^19.0.0', esbuild: '' })).toEqual([]);
      expect(logSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['a file path', 'file:../vendor/esbuild'],
      ['a git repository', 'github:owner/esbuild'],
      ['a workspace protocol', 'workspace:*'],
      ['a catalog reference', 'catalog:'],
      ['an archive URL', 'https://registry.example.com/esbuild-0.28.1.tgz'],
      ['a version followed by other words', '0.28.1 extra words'],
    ])('leaves out a version that is %s and names the dependency', (_kind, version) => {
      expect(runtimeDependencySpecs(RUNTIME_DEPS, { esbuild: version, openai: '^5.0.0' })).toEqual(['openai@^5.0.0']);
      expect(logged()).toContain('Not installing esbuild in the function');
      expect(logged()).not.toContain('openai');
    });

    it('leaves out a version that is not a string', () => {
      expect(runtimeDependencySpecs(RUNTIME_DEPS, { esbuild: { version: '1' } })).toEqual([]);
      expect(logged()).toContain('Not installing esbuild in the function');
    });
  });

  describe('postBundle', () => {
    let projectDir: string;
    let outDir: string;
    let funcDir: string;

    async function writeProject(dependencies: Record<string, unknown>, devDependencies: Record<string, unknown> = {}) {
      await writeFile(
        path.join(projectDir, 'package.json'),
        JSON.stringify({ name: 'vercel-app', dependencies, devDependencies }),
      );
    }

    beforeEach(async () => {
      projectDir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-vercel-deps-'));
      outDir = path.join(projectDir, 'dist');
      funcDir = path.join(projectDir, '.vercel', 'output', 'functions', 'index.func');
      await mkdir(outDir, { recursive: true });
      await writeFile(path.join(outDir, 'handler.cjs'), 'module.exports = () => undefined;\n');
    });

    afterEach(async () => {
      await rm(projectDir, { recursive: true, force: true });
    });

    it('runs npm through the package-manager helper with each spec as its own argument', async () => {
      spawnToolMock.mockImplementationOnce(() => fakeChild({ code: 0 }));
      await writeProject({ esbuild: '^0.28.1', openai: '^5.0.0' }, { '@anthropic-ai/sdk': '>=0.30.0 <1.0.0' });

      await vercelAdapter.postBundle?.(outDir, projectDir, 'handler.cjs');

      expect(spawnToolMock).toHaveBeenCalledTimes(1);
      const [tool, options] = spawnToolMock.mock.calls[0] as [ToolCommand, Record<string, unknown>];
      expect(tool).toEqual(
        packageManagerCommand('npm', [
          'install',
          '--omit=dev',
          '--',
          'esbuild@^0.28.1',
          'openai@^5.0.0',
          '@anthropic-ai/sdk@>=0.30.0 <1.0.0',
        ]),
      );
      expect(options).toMatchObject({ cwd: funcDir });
      expect(options).not.toHaveProperty('shell');
      expect(JSON.parse(await readFile(path.join(funcDir, '.vc-config.json')))).toMatchObject({ handler: 'handler.cjs' });
    });

    it('does not run npm when no runtime dependency can be installed', async () => {
      await writeProject({ esbuild: 'workspace:*' });

      await vercelAdapter.postBundle?.(outDir, projectDir, 'handler.cjs');

      expect(spawnToolMock).not.toHaveBeenCalled();
      expect(await fileExists(path.join(funcDir, 'package.json'))).toBe(false);
      expect(logged()).toContain('Not installing esbuild in the function');
    });

    it('finishes the build with a warning that carries the npm error when the install fails', async () => {
      spawnToolMock.mockImplementationOnce(() => fakeChild({ code: 1, stderr: 'npm error 404 Not Found - esbuild@0.0.1' }));
      await writeProject({ esbuild: '0.0.1' });

      await expect(vercelAdapter.postBundle?.(outDir, projectDir, 'handler.cjs')).resolves.toBeUndefined();

      expect(logged()).toContain('Could not install esbuild@0.0.1 in the function');
      expect(logged()).toContain('npm error 404 Not Found - esbuild@0.0.1');
      expect(await fileExists(path.join(funcDir, '.vc-config.json'))).toBe(true);
    });

    it('finishes the build with a warning when npm cannot start', async () => {
      spawnToolMock.mockImplementationOnce(() => fakeChild({ error: new Error('spawn npm ENOENT') }));
      await writeProject({ openai: '^5.0.0' });

      await expect(vercelAdapter.postBundle?.(outDir, projectDir, 'handler.cjs')).resolves.toBeUndefined();

      expect(logged()).toContain('Could not install openai@^5.0.0 in the function');
      expect(logged()).toContain('spawn npm ENOENT');
    });

    const posixIt = process.platform === 'win32' ? it.skip : it;

    posixIt('passes a range with spaces and comparison signs to npm as one argument', async () => {
      const binDir = path.join(projectDir, 'bin');
      const argsLog = path.join(projectDir, 'npm-args.log');
      await mkdir(binDir, { recursive: true });
      await writeFile(path.join(binDir, 'npm'), `#!/bin/sh\nfor arg in "$@"; do printf '%s\\n' "$arg"; done > "${argsLog}"\n`);
      await chmod(path.join(binDir, 'npm'), 0o755);
      await writeProject({ '@anthropic-ai/sdk': '>=0.30.0 <1.0.0' });
      const { spawnTool: realSpawnTool } = jest.requireActual<typeof import('../../../../shared/tool-command')>(
        '../../../../shared/tool-command',
      );
      // A real process, with a stand-in npm first on PATH that records its arguments.
      spawnToolMock.mockImplementationOnce((tool, options) =>
        realSpawnTool(tool, { ...options, env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env['PATH']}` } }),
      );

      await vercelAdapter.postBundle?.(outDir, projectDir, 'handler.cjs');

      expect((await readFile(argsLog)).split('\n').filter(Boolean)).toEqual([
        'install',
        '--omit=dev',
        '--',
        '@anthropic-ai/sdk@>=0.30.0 <1.0.0',
      ]);
      expect(await fileExists(path.join(funcDir, '=0.30.0'))).toBe(false);
      expect(logged()).not.toContain('Could not install');
    });
  });
});
