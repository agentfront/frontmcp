/**
 * E2E: what a person or a script meets when they run what `frontmcp build --target cli --js` and `--target node` write:
 * the inputs a command sends, a call through a symlink, both installers, and the builds of a project with
 * `"type": "module"`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';

import { cp, fileExists, mkdir, mkdtemp, readdir, readJSON, rm, symlink, writeFile } from '@frontmcp/utils';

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
  dependencies: { '@frontmcp/sdk': '^1.15.0', 'reflect-metadata': '^0.2.2' },
};

const PROJECT = {
  'package.json': JSON.stringify(PACKAGE),
  'tsconfig.json': JSON.stringify({
    compilerOptions: {
      target: 'es2022',
      module: 'esnext',
      moduleResolution: 'node',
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
  'src/find-orders.tool.ts': `import { PublicMcpError, Tool, ToolContext, z, type ToolInputOf } from '@frontmcp/sdk';

const inputSchema = {
  late: z.boolean().optional(),
  paid: z.boolean().default(true),
  limit: z.number().int().default(20),
  ids: z.array(z.number()).optional(),
  priority: z.literal([1, 2]).optional(),
  where: z.object({ city: z.string() }).optional(),
};

@Tool({ name: 'find_orders', description: 'Find orders', inputSchema })
export default class FindOrdersTool extends ToolContext {
  async execute(input: ToolInputOf<{ inputSchema: typeof inputSchema }>) {
    if (input.limit === 0) this.fail(new PublicMcpError('Ask for one order or more.'));
    return input;
  }
}
`,
  'src/close-orders.tool.ts': `import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({ name: 'close_orders', description: 'Close orders', inputSchema: { notify: z.boolean() } })
export default class CloseOrdersTool extends ToolContext {
  async execute(input: { notify: boolean }) {
    return input;
  }
}
`,
  'src/count-orders.tool.ts': `import { Tool, ToolContext, z } from '@frontmcp/sdk';

const inputSchema = { where: z.object({ city: z.string() }).default({ city: 'Rome' }) };

@Tool({ name: 'count_orders', description: 'Count orders', inputSchema })
export default class CountOrdersTool extends ToolContext {
  async execute(input: { where: { city: string } }) {
    return input;
  }
}
`,
  // tsc copies the imported package.json next to the compiled files
  'src/main.ts': `import 'reflect-metadata';
import { App, FrontMcp } from '@frontmcp/sdk';

import { version } from '../package.json';
import CloseOrdersTool from './close-orders.tool';
import CountOrdersTool from './count-orders.tool';
import FindOrdersTool from './find-orders.tool';

@App({ id: 'orders', name: 'Orders', tools: [FindOrdersTool, CloseOrdersTool, CountOrdersTool] })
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

  const defaults = { paid: true, limit: 20 };
  it.each([
    [[], defaults],
    [['--late'], { ...defaults, late: true }],
    [['--no-late'], { ...defaults, late: false }],
    [['--late', 'false'], { ...defaults, late: false }],
    [['--no-paid'], { ...defaults, paid: false }],
    [['--ids', '1', '2'], { ...defaults, ids: [1, 2] }],
    [['--priority', '2'], { ...defaults, priority: 2 }],
    [['--limit', '3', '--where', '{"city":"Oslo"}'], { ...defaults, limit: 3, where: { city: 'Oslo' } }],
  ])('a command with %j gives the tool %j', (args, expected) => {
    const { stdout, exitCode } = run(program(), ['find-orders', ...args]);

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual(expected);
  });

  it.each([
    [[], false],
    [['--notify'], true],
    [['--no-notify'], false],
  ])('a required yes/no input with %j gives the tool %j', (args, notify) => {
    const { stdout, exitCode } = run(program(), ['close-orders', ...args]);

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ notify });
  });

  it('an object input with a default is sent as that default', () => {
    const { stdout, exitCode } = run(program(), ['count-orders']);

    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ where: { city: 'Rome' } });
  });

  it("prints a tool's error on stdout", () => {
    const { stdout, stderr, exitCode } = run(program(), ['find-orders', '--limit', '0']);

    expect({ stdout, stderr, exitCode }).toEqual({
      stdout: 'Error: Ask for one order or more.\n',
      stderr: '',
      exitCode: 1,
    });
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
      dependencies: { '@frontmcp/sdk': expect.stringMatching(/^\d+\.\d+\.\d+/) },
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

  it('is installed without npm only where its packages are found', async () => {
    const home = await mkdtemp(path.join(outside, 'no-npm-home-'));
    await writeFile(path.join(home, 'npm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const env = { HOME: home, PATH: `${home}${path.delimiter}${process.env['PATH']}` };
    const installIn = (prefix: string) => run(program(), ['install', '--prefix', prefix, '--bin-dir', home], env);
    const installer = path.join(project, 'dist', 'cli', `install-${APP_NAME}.sh`);

    expect(installIn(home)).toMatchObject({ exitCode: 1, stdout: expect.not.stringContaining('Installed.') });
    expect(run('bash', [installer, '--yes'], env)).toMatchObject({ exitCode: 1 });

    expect(installIn(path.join(project, 'installed'))).toMatchObject({ exitCode: 0 });
    expect(run(path.join(home, APP_NAME), ['find-orders'], env)).toMatchObject({ exitCode: 0 });
  });
});

posixDescribe('a cli build into the folder of the project', () => {
  const own = {
    ...PACKAGE,
    scripts: { prepare: 'node scripts/prepare.cjs' },
    devDependencies: { 'dev-tools': 'file:./tools/dev-tools.tgz' },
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
      expect(list?.dependencies).toHaveProperty(['@frontmcp/sdk'], expect.stringMatching(/^\d+\.\d+\.\d+/));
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

describe('frontmcp dev in a project without tsx', () => {
  let project: string;

  beforeAll(async () => {
    project = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-no-tsx-'));
    await mkdir(path.join(project, 'src'));
    await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'bare', version: '1.0.0' }));
    await writeFile(path.join(project, 'src', 'main.ts'), 'export default {};\n');
  });

  afterAll(() => rm(project, { recursive: true, force: true }));

  it('says how to install it when npx has to fetch it', async () => {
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
