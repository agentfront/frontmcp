/**
 * E2E: what a person or a script meets when they run what `frontmcp build --target cli --js` and `--target node` write:
 * the inputs a command sends, where errors go, a call through a symlink, both installers, and the builds of a project
 * with `"type": "module"`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  copyFile,
  cp,
  fileExists,
  mkdir,
  mkdtemp,
  readdir,
  readJSON,
  realpath,
  rm,
  symlink,
  writeFile,
} from '@frontmcp/utils';

import {
  createScratchProject,
  freePort,
  isListening,
  removeScratchProject,
  ROOT_DIR,
  waitFor,
} from './helpers/dev-cli';
import { npmStandIn, runFrontmcpCli, type CliResult } from './helpers/exec-cli';

const APP_NAME = 'orders-demo';
const TIMEOUT = 180_000;

const PACKAGE = {
  name: APP_NAME,
  version: '1.2.3',
  dependencies: { '@frontmcp/sdk': '^2.0.0', 'reflect-metadata': '^0.2.2' },
  devDependencies: { '@modelcontextprotocol/client': '^2.5.0' },
};

const PROJECT = {
  'package.json': JSON.stringify(PACKAGE),
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      module: 'esnext',
      moduleResolution: 'bundler',
      types: ['node'],
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      resolveJsonModule: true,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
    },
    include: ['src/**/*.ts'],
  }),
  'src/find-orders.tool.ts': `import { Tool, ToolContext, z, type ToolInputOf } from '@frontmcp/sdk';

const inputSchema = {
  late: z.boolean().optional(),
  limit: z.number().int().default(20),
  ids: z.array(z.number()).optional(),
  where: z.object({ city: z.string() }).default({ city: 'Rome' }),
};

@Tool({ name: 'find_orders', description: 'Find orders', inputSchema })
export default class FindOrdersTool extends ToolContext {
  async execute(input: ToolInputOf<{ inputSchema: typeof inputSchema }>) {
    if (input.limit === 0) this.fail('Ask for one order or more.');
    return input;
  }
}
`,
  // tsc copies the imported package.json next to the compiled files
  'src/main.ts': `import 'reflect-metadata';
import { App, FrontMcp } from '@frontmcp/sdk';

import { version } from '../package.json';
import FindOrdersTool from './find-orders.tool';

@App({ id: 'orders', name: 'Orders', tools: [FindOrdersTool] })
class OrdersApp {}

@FrontMcp({ info: { name: '${APP_NAME}', version }, apps: [OrdersApp], http: { entryPath: '/mcp' } })
export default class Server {}
`,
};

const posixDescribe = process.platform === 'win32' ? describe.skip : describe;

function run(program: string, args: string[], env: Record<string, string> = {}): CliResult {
  const result = spawnSync(program, args, {
    cwd: os.tmpdir(),
    env: { ...process.env, NODE_ENV: 'test', ...env },
    encoding: 'utf-8',
    timeout: 60_000,
  });
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
}

function buildTarget(project: string, ...target: string[]): void {
  const { exitCode, stdout, stderr } = runFrontmcpCli(['build', '--target', ...target], undefined, project, TIMEOUT);
  if (exitCode !== 0) throw new Error(`The ${target[0]} build failed:\n${stdout}${stderr}`);
}

posixDescribe('the program a cli build writes', () => {
  let project: string;
  let outside: string;

  beforeAll(async () => {
    project = await createScratchProject('program', PROJECT);
    outside = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-program-'));
    buildTarget(project, 'cli', '--js');
  }, TIMEOUT);

  afterAll(async () => {
    await removeScratchProject(project);
    await rm(outside, { recursive: true, force: true });
  });

  const program = () => path.join(project, 'dist', 'cli', APP_NAME);

  const defaults = { limit: 20, where: { city: 'Rome' } };
  it.each([
    [[], defaults],
    [['--late'], { ...defaults, late: true }],
    [['--no-late'], { ...defaults, late: false }],
    [['--late', 'false'], { ...defaults, late: false }],
    [['--ids', '1', '2'], { ...defaults, ids: [1, 2] }],
    [['--limit', '3', '--where', '{"city":"Oslo"}'], { limit: 3, where: { city: 'Oslo' } }],
  ])('a command with %j gives the tool %j', (args, expected) => {
    const { stdout, exitCode } = run(program(), ['find-orders', ...args]);

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual(expected);
  });

  it("prints a tool's error on stderr, and as the JSON document on stdout with --output json", () => {
    const failing = ['find-orders', '--limit', '0'];
    const text = run(program(), failing);
    const json = run(program(), ['--output', 'json', ...failing]);

    expect(text).toMatchObject({ exitCode: 1, stdout: '', stderr: 'Error: Ask for one order or more.\n' });
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ isError: true });
  });

  it('runs through a symlink, as npm links a global program', async () => {
    const link = path.join(outside, 'linked');
    await symlink(program(), link);

    expect(run(link, ['find-orders'])).toMatchObject({ exitCode: 0 });
  });

  it('is installed by its own script with all it needs', async () => {
    const home = await mkdtemp(path.join(outside, 'script-home-'));
    const env = { HOME: home, ...(await npmStandIn(home)) };
    const installer = path.join(project, 'dist', 'cli', `install-${APP_NAME}.sh`);

    expect(run('bash', [installer, '--yes'], env)).toMatchObject({ exitCode: 0 });

    const appDir = path.join(home, '.frontmcp', 'apps', APP_NAME);
    expect(run(path.join(appDir, APP_NAME), ['find-orders'], env)).toMatchObject({ exitCode: 0 });
    expect(await readJSON(path.join(appDir, 'package.json'))).toMatchObject({
      type: 'commonjs',
      dependencies: {
        '@frontmcp/sdk': expect.stringMatching(/^\d+\.\d+\.\d+/),
        '@modelcontextprotocol/client': '^2.5.0',
      },
    });
  });

  it('installs itself with all it needs', async () => {
    const home = await mkdtemp(path.join(outside, 'install-home-'));
    const env = { HOME: home, ...(await npmStandIn(home)) };
    const binDir = path.join(home, 'bin');

    const installed = run(program(), ['install', '--prefix', home, '--bin-dir', binDir], env);

    expect(installed).toMatchObject({ exitCode: 0 });
    expect(run(path.join(binDir, APP_NAME), ['find-orders'], env)).toMatchObject({ exitCode: 0 });
  });

  it('does not say it is installed when npm fails', async () => {
    const home = await mkdtemp(path.join(outside, 'failed-home-'));
    await writeFile(path.join(home, 'npm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { HOME: home, PATH: `${home}${path.delimiter}${process.env['PATH']}` };

    const { exitCode, stdout } = run(program(), ['install', '--prefix', home, '--bin-dir', home], env);

    expect(exitCode).toBe(1);
    expect(stdout).not.toContain('Installed.');
  });
});

posixDescribe('a cli build into the folder of the project', () => {
  const own = {
    ...PACKAGE,
    scripts: { prepare: 'node scripts/prepare.cjs' },
    devDependencies: { ...PACKAGE.devDependencies, 'dev-tools': 'file:./tools/dev-tools.tgz' },
  };
  const tsconfig = JSON.parse(PROJECT['tsconfig.json']) as { compilerOptions: object };
  let project: string;

  beforeAll(async () => {
    project = await createScratchProject('own-folder', {
      ...PROJECT,
      'package.json': JSON.stringify(own),
      // Without `exclude`, tsc leaves the output folder out of the sources, which here is the whole project
      'tsconfig.json': JSON.stringify({
        ...tsconfig,
        compilerOptions: { ...tsconfig.compilerOptions, rootDir: 'src' },
        exclude: ['node_modules'],
      }),
      'src/main.ts': PROJECT['src/main.ts'].replace(
        "import { version } from '../package.json'",
        "const version = '1.2.3'",
      ),
      'frontmcp.config.js': `module.exports = { name: '${APP_NAME}', deployments: [{ target: 'cli', outDir: '.' }] };\n`,
    });
    buildTarget(project, 'cli', '--js');
  }, TIMEOUT);

  afterAll(() => removeScratchProject(project));

  it.each([
    ['its script', 'bash', () => [path.join(project, `install-${APP_NAME}.sh`), '--yes'], `.frontmcp/apps/${APP_NAME}`],
    [
      'its command',
      '',
      (home: string) => ['install', '--prefix', path.join(home, '.frontmcp'), '--bin-dir', path.join(home, 'bin')],
      'bin',
    ],
  ])('keeps the package.json, and %s installs only what the program loads', async (_name, program, args, startsIn) => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-own-folder-'));
    try {
      const env = { HOME: home, ...(await npmStandIn(home)) };
      const installed = run(program || path.join(project, APP_NAME), args(home), env);

      expect(installed).toMatchObject({ exitCode: 0 });
      const list = await readJSON<PackageJson>(path.join(home, '.frontmcp', 'apps', APP_NAME, 'package.json'));
      expect(list).not.toHaveProperty('scripts');
      expect(list).not.toHaveProperty('devDependencies');
      expect(list?.dependencies).toHaveProperty(['@modelcontextprotocol/client'], '^2.5.0');
      expect(run(path.join(home, startsIn, APP_NAME), ['find-orders'], env)).toMatchObject({ exitCode: 0 });
      expect(await readJSON(path.join(project, 'package.json'))).toEqual(own);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

it(
  'a build with --no-clean writes the package.json of its output, after one that failed once it had compiled',
  async () => {
    const project = await createScratchProject('failed-late', PROJECT);
    try {
      const main = path.join(project, 'src', 'main.ts');
      await writeFile(main, `${PROJECT['src/main.ts']}throw new Error('not ready');\n`);
      expect(() => buildTarget(project, 'cli', '--js', '--no-clean')).toThrow('not ready');

      await writeFile(main, PROJECT['src/main.ts']);
      buildTarget(project, 'cli', '--js', '--no-clean');

      const output = path.join(project, 'dist', 'cli');
      expect(await readJSON(path.join(output, 'package.json'))).toMatchObject({ type: 'commonjs', private: true });
      expect(await fileExists(path.join(output, `${APP_NAME}.package.json`))).toBe(false);
    } finally {
      await removeScratchProject(project);
    }
  },
  TIMEOUT,
);

posixDescribe('the builds of a project with "type": "module"', () => {
  let project: string;

  beforeAll(async () => {
    const packageJson = JSON.stringify({ ...PACKAGE, type: 'module' });
    project = await createScratchProject('es-module', { ...PROJECT, 'package.json': packageJson });
  });

  afterAll(() => removeScratchProject(project));

  it(
    'cli: runs a command',
    () => {
      buildTarget(project, 'cli', '--js');
      expect(run(path.join(project, 'dist', 'cli', APP_NAME), ['find-orders'])).toMatchObject({ exitCode: 0 });
    },
    TIMEOUT,
  );

  it(
    'cli: builds again with --no-clean, once the code that did not compile is corrected',
    async () => {
      const main = path.join(project, 'src', 'main.ts');
      await rm(path.join(project, 'dist'), { recursive: true, force: true });
      await writeFile(main, `${PROJECT['src/main.ts']}export const wrong: number = 'text';\n`);
      expect(() => buildTarget(project, 'cli', '--js', '--no-clean')).toThrow('TS2322');

      await writeFile(main, PROJECT['src/main.ts']);
      buildTarget(project, 'cli', '--js', '--no-clean');

      expect(run(path.join(project, 'dist', 'cli', APP_NAME), ['find-orders'])).toMatchObject({ exitCode: 0 });
    },
    TIMEOUT,
  );

  it(
    'node: starts the server',
    async () => {
      buildTarget(project, 'node');
      const port = await freePort();
      const server: ChildProcess = spawn('node', [path.join(project, 'dist', 'node', `${APP_NAME}.bundle.js`)], {
        env: { ...process.env, NODE_ENV: 'test', PORT: String(port) },
        stdio: 'ignore',
      });
      try {
        await waitFor(() => isListening(port), 20_000, 'the server');
        expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
      } finally {
        server.kill('SIGKILL');
      }
    },
    TIMEOUT,
  );
});

describe('the program a single executable holds', () => {
  let scratch: string;

  beforeAll(async () => {
    scratch = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-single-executable-'));
  });

  afterAll(() => rm(scratch, { recursive: true, force: true }));

  it(
    'runs with no node_modules at all',
    async () => {
      const project = path.join(scratch, 'with-packages', 'project');
      const modules = path.join(project, 'node_modules');
      await mkdir(path.join(project, 'src'), { recursive: true });
      for (const [file, content] of Object.entries(PROJECT)) await writeFile(path.join(project, file), content);
      // The packages as published: esbuild would read the workspace's own ones from their TypeScript sources
      for (const name of ['auth', 'di', 'guard', 'lazy-zod', 'protocol', 'sdk', 'uipack', 'utils']) {
        const built = await realpath(path.join(ROOT_DIR, 'node_modules', '@frontmcp', name));
        await cp(path.join(built, 'dist'), path.join(modules, '@frontmcp', name), { recursive: true });
      }
      await cp(path.join(ROOT_DIR, 'libs', 'cli', 'dist'), path.join(modules, 'frontmcp'), { recursive: true });
      await symlink(path.join(ROOT_DIR, 'node_modules'), path.join(scratch, 'with-packages', 'node_modules'));

      const cli = path.join(modules, 'frontmcp', 'src', 'core', 'cli.js');
      // The bundle is written before the executable, which needs tools a computer may not have
      const build = spawnSync('node', [cli, 'build', '--target', 'cli'], { cwd: project, encoding: 'utf-8' });
      const bundle = path.join(project, 'dist', 'cli', `${APP_NAME}-cli.bundle.js`);
      if (!(await fileExists(bundle))) throw new Error(`The build failed:\n${build.stdout}${build.stderr}`);
      const alone = path.join(scratch, 'alone.js');
      await copyFile(bundle, alone);

      expect(run('node', [alone, 'find-orders'])).toMatchObject({ exitCode: 0, stderr: '' });
    },
    TIMEOUT,
  );
});

describe('a project without the packages a command needs', () => {
  let project: string;

  beforeAll(async () => {
    project = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-missing-packages-'));
    await mkdir(path.join(project, 'src'));
    await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'bare', version: '1.0.0' }));
    await writeFile(path.join(project, 'src', 'main.ts'), 'export default {};\n');
  });

  afterAll(() => rm(project, { recursive: true, force: true }));

  it('build --target cli names the MCP client before it compiles', () => {
    const { exitCode, stdout, stderr } = runFrontmcpCli(['build', '--target', 'cli', '--js'], undefined, project);

    expect(exitCode).toBe(1);
    expect(stdout + stderr).toContain('npm install @modelcontextprotocol/client');
    expect(stdout).not.toContain('compiling TypeScript');
  });

  it('dev names tsx when npx has to fetch it', async () => {
    // The workspace has tsx above the CLI, so the CLI runs from a copy with only its own dependencies
    const modules = path.join(project, 'node_modules');
    const cli = path.join(modules, 'frontmcp');
    await cp(path.join(ROOT_DIR, 'libs', 'cli', 'dist'), cli, { recursive: true });
    for (const name of Object.keys((await readJSON<PackageJson>(path.join(cli, 'package.json')))?.dependencies ?? {})) {
      await mkdir(path.dirname(path.join(modules, name)), { recursive: true });
      await symlink(path.join(ROOT_DIR, 'node_modules', name), path.join(modules, name));
    }
    const binDir = await mkdtemp(path.join(project, 'bin-'));
    await writeFile(path.join(binDir, 'npx'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const dev = spawnSync(
      'node',
      [path.join(cli, 'src', 'core', 'cli.js'), 'dev', '--port', String(await freePort())],
      {
        cwd: project,
        env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env['PATH']}` },
        encoding: 'utf-8',
        timeout: 30_000,
      },
    );

    expect(await readdir(modules)).not.toContain('tsx');
    expect(dev.status).toBe(1);
    expect(dev.stderr).toContain('npm install -D tsx');
  });
});

interface PackageJson {
  dependencies?: Record<string, string>;
}
