/**
 * E2E: `frontmcp build` in a project whose tsconfig.json sets no `rootDir`. The output mirrors the common folder of
 * the sources, `dist/<target>/main.js` for `src/main.ts`, and a source above the project folder is built too.
 * A tsconfig.json made for type checks only (`noEmit`) builds as well,
 * and an `incremental` project builds each time as if it were the first.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';

import { fileExists } from '@frontmcp/utils';

import {
  createScratchProject,
  freePort,
  helloServerFiles,
  helloToolSource,
  removeScratchProject,
} from './helpers/dev-cli';
import { runFrontmcpCli } from './helpers/exec-cli';
import { McpJsonRpcClient, waitForPort } from './helpers/mcp-client';

const TIMEOUT = 180_000;
const BUILD_TIMEOUT = 90_000;

const TSCONFIG = {
  compilerOptions: {
    target: 'es2021',
    module: 'esnext',
    moduleResolution: 'bundler',
    experimentalDecorators: true,
    emitDecoratorMetadata: true,
    esModuleInterop: true,
    skipLibCheck: true,
    strict: true,
  },
  include: ['src/**/*'],
};

function projectFiles(): Record<string, string> {
  return {
    ...helloServerFiles({ http: `{ entryPath: '/mcp' }` }),
    'tsconfig.json': JSON.stringify(TSCONFIG),
    'package.json': JSON.stringify({ name: 'no-root-dir', version: '1.0.0', private: true }),
  };
}

function build(target: string, cwd: string): void {
  const { exitCode, stdout, stderr } = runFrontmcpCli(['build', '--target', target], undefined, cwd, BUILD_TIMEOUT);
  expect({ exitCode, output: exitCode === 0 ? '' : `${stdout}${stderr}` }).toEqual({ exitCode: 0, output: '' });
}

describe('frontmcp build without rootDir in tsconfig.json', () => {
  let scratch: string | undefined;
  let server: ChildProcess | undefined;

  async function greetingOf(projectDir: string): Promise<string> {
    const port = await freePort();
    server = spawn(process.execPath, [path.join('dist', 'node', 'no-root-dir.bundle.js')], {
      cwd: projectDir,
      env: { ...process.env, PORT: String(port) },
      stdio: 'ignore',
    });
    await waitForPort(port, 60_000);
    const client = McpJsonRpcClient.forPort(port);
    await client.initialize();
    return JSON.stringify((await client.callTool('hello', { name: 'Ada' })).result);
  }

  afterEach(async () => {
    server?.kill('SIGKILL');
    server = undefined;
    if (scratch) await removeScratchProject(scratch);
    scratch = undefined;
  });

  it(
    'builds a server for node that starts',
    async () => {
      scratch = await createScratchProject('no-root-dir', projectFiles());

      build('node', scratch);

      expect(await greetingOf(scratch)).toContain('Hello, Ada!');
    },
    TIMEOUT,
  );

  it(
    'builds a server for node that starts when the project sets noEmit',
    async () => {
      const compilerOptions = { ...TSCONFIG.compilerOptions, noEmit: true };
      scratch = await createScratchProject('no-emit', {
        ...projectFiles(),
        'tsconfig.json': JSON.stringify({ ...TSCONFIG, compilerOptions }),
      });

      build('node', scratch);

      expect(await greetingOf(scratch)).toContain('Hello, Ada!');
    },
    TIMEOUT,
  );

  it(
    'builds an incremental project twice, and the second server starts',
    async () => {
      const compilerOptions = { ...TSCONFIG.compilerOptions, incremental: true };
      scratch = await createScratchProject('incremental', {
        ...projectFiles(),
        'tsconfig.json': JSON.stringify({ ...TSCONFIG, compilerOptions }),
      });

      build('node', scratch);
      build('node', scratch);

      expect(await greetingOf(scratch)).toContain('Hello, Ada!');
    },
    TIMEOUT,
  );

  it(
    'mirrors src/ in the output of the sdk target',
    async () => {
      scratch = await createScratchProject('no-root-dir', projectFiles());

      build('sdk', scratch);

      expect(await fileExists(path.join(scratch, 'dist', 'sdk', 'main.js'))).toBe(true);
      expect(await fileExists(path.join(scratch, 'dist', 'sdk', 'hello.tool.d.ts'))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    'builds a server with a source above the project folder',
    async () => {
      const files = Object.entries(projectFiles()).map(([name, content]) => [`app/${name}`, content]);
      scratch = await createScratchProject('no-root-dir', {
        ...Object.fromEntries(files),
        'shared/hello.tool.ts': helloToolSource('Shared hello'),
        'app/src/hello.tool.ts': `export { default } from '../../shared/hello.tool';\n`,
      });
      const projectDir = path.join(scratch, 'app');

      build('node', projectDir);

      expect(await greetingOf(projectDir)).toContain('Shared hello, Ada!');
    },
    TIMEOUT,
  );
});
