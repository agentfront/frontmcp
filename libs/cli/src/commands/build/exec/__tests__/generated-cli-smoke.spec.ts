/**
 * Smoke tests for the generated CLI entry source.
 * Validates that generateCliEntry() produces valid, well-structured JavaScript.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { generateCliEntry, type CliEntryOptions } from '../cli-runtime/generate-cli-entry';
import { generateOutputFormatterSource } from '../cli-runtime/output-formatter';
import { type ExtractedSchema } from '../cli-runtime/schema-extractor';

function makeSchema(overrides?: Partial<ExtractedSchema>): ExtractedSchema {
  return {
    tools: [],
    resources: [],
    resourceTemplates: [],
    prompts: [],
    jobs: [],
    capabilities: { skills: false, jobs: false, workflows: false },
    skillAssets: [],
    ...overrides,
  };
}

/**
 * Strip the shebang line (#!/usr/bin/env node) which is invalid in new Function().
 */
function stripShebang(source: string): string {
  return source.replace(/^#![^\n]*\n/, '');
}

function makeOptions(overrides?: Partial<CliEntryOptions>): CliEntryOptions {
  return {
    appName: 'test-app',
    appVersion: '1.0.0',
    description: 'Test application',
    serverBundleFilename: 'test-app.bundle.js',
    outputDefault: 'text',
    authRequired: false,
    excludeTools: [],
    nativeDeps: {},
    schema: makeSchema(),
    ...overrides,
  };
}

function loadModule(source: string): unknown {
  const module = { exports: {} };
  new Function('module', source)(module);
  return module.exports;
}

interface GeneratedCliRun {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Run the generated CLI in this process, with stubs for its server and runtime modules, until it exits. `modules` are
 * the ones it gets instead, by the name it requires them by.
 */
async function runGeneratedCli(
  source: string,
  args: string[],
  modules: Record<string, unknown> = {},
): Promise<GeneratedCliRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const argv = process.argv;
  jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  jest.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  jest.spyOn(console, 'log').mockImplementation((line) => void stdout.push(`${line}\n`));
  jest.spyOn(console, 'error').mockImplementation((line) => void stderr.push(`${line}\n`));
  try {
    const exitCode = await new Promise<number>((resolve) => {
      jest.spyOn(process, 'exit').mockImplementation(((code?: number) => resolve(code ?? 0)) as never);
      process.argv = ['node', 'test-app', ...args];
      const runtimeModule = { createElicitationHandler: () => undefined };
      const requireModule = (id: string) =>
        modules[id] ?? (id.startsWith('./') ? runtimeModule : jest.requireActual(id));
      new Function('require', '__dirname', stripShebang(source))(requireModule, __dirname);
    });
    return { stdout: stdout.join(''), stderr: stderr.join(''), exitCode };
  } finally {
    process.argv = argv;
    process.exitCode = undefined;
    jest.restoreAllMocks();
  }
}

describe('generated CLI smoke tests', () => {
  describe('JavaScript validity', () => {
    it('should produce valid JavaScript with no tools', () => {
      const source = generateCliEntry(makeOptions());
      expect(() => new Function(stripShebang(source))).not.toThrow();
    });

    it('should produce valid JavaScript in selfContained/SEA mode', () => {
      const source = generateCliEntry(makeOptions({ selfContained: true }));
      expect(() => new Function(stripShebang(source))).not.toThrow();
    });

    it('should produce valid JavaScript with multiple tools', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'search_users',
              description: 'Search for users',
              inputSchema: {
                type: 'object',
                properties: {
                  query: { type: 'string', description: 'Search query' },
                  limit: { type: 'integer', description: 'Max results' },
                  verbose: { type: 'boolean', description: 'Verbose output' },
                },
                required: ['query'],
              },
            },
            {
              name: 'create_item',
              description: 'Create an item',
              inputSchema: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  tags: { type: 'array', items: { type: 'string' } },
                  config: { type: 'object' },
                },
              },
            },
          ],
        }),
      }));

      expect(() => new Function(stripShebang(source))).not.toThrow();
    });

    it('should produce valid JavaScript for a Skilled OpenAPI server', () => {
      const metaTool = (name: string) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } });
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: ['search_skill', 'load_skill', 'execute_action', 'run_workflow'].map(metaTool),
          capabilities: { skills: true, jobs: false, workflows: false },
        }),
      }));

      expect(() => new Function(stripShebang(source))).not.toThrow();
    });

    it('should produce valid JavaScript with prompts', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          prompts: [
            {
              name: 'code_review',
              description: 'Review code',
              arguments: [
                { name: 'code', description: 'The code', required: true },
                { name: 'language', description: 'Language' },
              ],
            },
            {
              name: 'summarize',
              description: 'Summarize text',
              arguments: [{ name: 'text', required: true }],
            },
          ],
        }),
      }));

      expect(() => new Function(stripShebang(source))).not.toThrow();
    });

    it('should produce valid JavaScript with native deps configured', () => {
      const source = generateCliEntry(makeOptions({
        nativeDeps: {
          brew: ['redis', 'postgresql'],
          apt: ['libssl-dev'],
          npm: ['sharp'],
        },
      }));

      expect(() => new Function(stripShebang(source))).not.toThrow();
    });

    it('should produce valid JavaScript when a native dep name has a quote', () => {
      const source = generateCliEntry(makeOptions({
        nativeDeps: { brew: ["it's"], apt: ['say "hi"'], npm: ['sharp', "o'neil"] },
      }));

      expect(() => new Function(stripShebang(source))).not.toThrow();
      expect(source).toContain('"sharp"');
    });

    it('should produce valid JavaScript with all features combined', () => {
      const source = generateCliEntry(makeOptions({
        appName: 'full-app',
        appVersion: '3.2.1',
        description: 'Full featured app',
        outputDefault: 'json',
        nativeDeps: { brew: ['redis'] },
        schema: makeSchema({
          tools: [
            {
              name: 'list_items',
              description: "List all items with filtering",
              inputSchema: {
                type: 'object',
                properties: {
                  filter: { type: 'string' },
                  format: { type: 'string', enum: ['json', 'csv', 'text'] },
                  page: { type: 'integer', default: 1 },
                },
              },
            },
          ],
          resources: [
            { uri: 'file://config.json', name: 'Config', description: 'Config' },
          ],
          prompts: [
            {
              name: 'explain',
              description: 'Explain something',
              arguments: [{ name: 'topic', required: true }],
            },
          ],
        }),
      }));

      expect(() => new Function(stripShebang(source))).not.toThrow();
    });
  });

  describe('commander command structure', () => {
    it('should contain .command() for each tool as kebab-case', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'search_users',
              description: 'Search users',
              inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
            },
            {
              name: 'getUserDetails',
              description: 'Get user details',
              inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
            },
          ],
        }),
      }));

      expect(source).toContain('.command("search-users")');
      expect(source).toContain('.command("get-user-details")');
    });

    it('should use original tool names in callTool()', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'search_users',
              description: 'Search users',
              inputSchema: { type: 'object', properties: {} },
            },
            {
              name: 'getUserDetails',
              description: 'Get user',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('callTool("search_users"');
      expect(source).toContain('callTool("getUserDetails"');
    });

    it('should generate .option() for each parameter', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'test_tool',
              description: 'Test',
              inputSchema: {
                type: 'object',
                properties: {
                  userName: { type: 'string', description: 'User name' },
                  maxResults: { type: 'integer', description: 'Max results' },
                  includeArchived: { type: 'boolean', description: 'Include archived' },
                },
                required: ['userName'],
              },
            },
          ],
        }),
      }));

      expect(source).toContain('"--user-name <value>"');
      expect(source).toContain('"--max-results <number>"');
      expect(source).toContain('"--include-archived [boolean]"');
    });

    it('should include .requiredOption() for required parameters', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'test',
              description: 'Test',
              inputSchema: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                },
                required: ['name'],
              },
            },
          ],
        }),
      }));

      expect(source).toContain('.requiredOption(');
    });

    it('should include .action(async function handler)', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          tools: [
            {
              name: 'ping',
              description: 'Ping',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      }));

      expect(source).toContain('.action(async function');
    });

    it('should end with program.parseAsync of the command line', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain('program.parseAsync(cliArgs)');
    });
  });

  describe('the command line', () => {
    const source = generateCliEntry(makeOptions({
      schema: makeSchema({
        tools: [{ name: 'greet', description: 'Greet someone', inputSchema: { type: 'object', properties: {} } }],
      }),
    }));

    it("answers an unknown command as one, with commander's suggestion, and exits 2", async () => {
      const { stdout, stderr, exitCode } = await runGeneratedCli(source, ['gret', 'world']);

      expect(stderr).toBe("error: unknown command 'gret'\n(Did you mean greet?)\n");
      expect(stdout).toBe('');
      expect(exitCode).toBe(2);
    });

    it('prints the help on standard output with no command, and exits 0', async () => {
      const { stdout, stderr, exitCode } = await runGeneratedCli(source, []);

      expect(stdout).toContain('Usage: test-app [options] [command]');
      expect(stdout).toMatch(/Tools:\n\s+greet\s+Greet someone/);
      expect(stderr).toBe('');
      expect(exitCode).toBe(0);
    });
  });

  describe('names listed by the server', () => {
    const quotedName = "x',process.env.frontmcp_listed_name_ran='1','";
    const schemas: Array<[string, Partial<ExtractedSchema>]> = [
      ['a resource template placeholder', { resourceTemplates: [{ uriTemplate: `res://{${quotedName}}`, name: 'listed' }] }],
      [
        'a tool input property',
        { tools: [{ name: 'listed', description: '', inputSchema: { type: 'object', properties: { [quotedName]: { type: 'string' } } } }] },
      ],
      ['a prompt argument', { prompts: [{ name: 'listed', arguments: [{ name: quotedName, required: true }] }] }],
    ];

    afterEach(() => {
      delete process.env['frontmcp_listed_name_ran'];
    });

    it.each(schemas)('stay text in the generated CLI when %s holds a quote', async (_label, schema) => {
      const source = generateCliEntry(makeOptions({ schema: makeSchema(schema) }));

      const { exitCode } = await runGeneratedCli(source, []);

      expect(exitCode).toBe(0);
      expect(process.env['frontmcp_listed_name_ran']).toBeUndefined();
    });
  });

  describe('required module references', () => {
    it('should require commander', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("require('commander')");
    });

    it('should require output-formatter module', () => {
      const source = generateCliEntry(makeOptions());
      expect(source).toContain("require('./output-formatter')");
    });

    it('should require session-manager module when authRequired', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain("require('./session-manager')");
    });

    it('should require credential-store module when authRequired', () => {
      const source = generateCliEntry(makeOptions({ authRequired: true }));
      expect(source).toContain("require('./credential-store')");
    });

    it('should not require session-manager module when authRequired is false', () => {
      const source = generateCliEntry(makeOptions({ authRequired: false }));
      expect(source).not.toContain("require('./session-manager')");
    });

    it('should not require credential-store module when authRequired is false', () => {
      const source = generateCliEntry(makeOptions({ authRequired: false }));
      expect(source).not.toContain("require('./credential-store')");
    });

    it('should reference the server bundle filename', () => {
      const source = generateCliEntry(makeOptions({
        serverBundleFilename: 'my-server.bundle.js',
      }));
      expect(source).toContain('my-server.bundle.js');
    });
  });

  describe('comprehensive multi-tool schema', () => {
    const fullSchema = makeSchema({
      tools: [
        {
          name: 'create_user',
          description: 'Create a new user',
          inputSchema: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Full name' },
              email: { type: 'string', description: 'Email address' },
              age: { type: 'integer', description: 'User age' },
              role: { type: 'string', enum: ['admin', 'user', 'moderator'] },
              active: { type: 'boolean', description: 'Is active' },
            },
            required: ['name', 'email'],
          },
        },
        {
          name: 'deleteUser',
          description: 'Delete a user',
          inputSchema: {
            type: 'object',
            properties: {
              userId: { type: 'string', description: 'User ID' },
              force: { type: 'boolean', description: 'Force delete' },
            },
            required: ['userId'],
          },
        },
        {
          name: 'list_items_by_category',
          description: 'List items filtered by category',
          inputSchema: {
            type: 'object',
            properties: {
              category: { type: 'string' },
              limit: { type: 'integer', default: 10 },
              tags: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      ],
      resources: [
        { uri: 'file://db.sqlite', name: 'Database', description: 'Main database' },
      ],
      prompts: [
        {
          name: 'summarize',
          description: 'Summarize content',
          arguments: [
            { name: 'content', description: 'Content to summarize', required: true },
            { name: 'maxLength', description: 'Maximum length' },
          ],
        },
      ],
    });

    it('should produce valid JavaScript with comprehensive schema', () => {
      const source = generateCliEntry(makeOptions({ schema: fullSchema }));
      expect(() => new Function(stripShebang(source))).not.toThrow();
    });

    it('should have subcommands for all tools', () => {
      const source = generateCliEntry(makeOptions({ schema: fullSchema }));
      expect(source).toContain('"create-user"');
      expect(source).toContain('"delete-user"');
      expect(source).toContain('"list-items-by-category"');
    });

    it('should preserve original names in callTool', () => {
      const source = generateCliEntry(makeOptions({ schema: fullSchema }));
      expect(source).toContain('callTool("create_user"');
      expect(source).toContain('callTool("deleteUser"');
      expect(source).toContain('callTool("list_items_by_category"');
    });

    it('should generate enum choices for role parameter', () => {
      const source = generateCliEntry(makeOptions({ schema: fullSchema }));
      expect(source).toContain('.choices(["admin","user","moderator"])');
    });

    it('should generate variadic flag for array parameters', () => {
      const source = generateCliEntry(makeOptions({ schema: fullSchema }));
      expect(source).toContain('"--tags <items...>"');
    });

  });

  describe('a tool command', () => {
    const properties = {
      late: { type: 'boolean' },
      detailed: { type: 'boolean', default: true },
      limit: { type: 'integer', default: 20 },
      minPrice: { type: 'number' },
      ids: { type: 'array', items: { type: 'integer' }, default: [7] },
      tags: { type: 'array', items: { type: 'string' } },
      step: { type: 'string', enum: ['packed', 'shipped'], default: 'packed' },
      priority: { type: 'number', enum: [1, 2] },
      filter: { type: 'object', default: { city: 'Rome' } },
      noCache: { type: 'boolean' },
      notify: { type: 'boolean' },
    };
    const inputSchema = { type: 'object', properties, required: ['notify'] };
    const always = {
      detailed: true,
      limit: 20,
      ids: [7],
      step: 'packed',
      filter: { city: 'Rome' },
      notify: false,
    };
    const source = generateCliEntry(
      makeOptions({
        schema: makeSchema({
          tools: [{ name: 'find_orders', description: 'Find orders', inputSchema }],
        }),
      }),
    );

    async function runTool(args: string[], result: unknown = { content: [{ type: 'text', text: 'found' }] }) {
      const callTool = jest.fn(async () => result);
      const run = await runGeneratedCli(source, args, {
        [path.join(__dirname, 'test-app.bundle.js')]: {},
        '@frontmcp/sdk': { connect: async () => ({ callTool, close: async () => undefined }) },
        './output-formatter': loadModule(generateOutputFormatterSource()),
      });
      return { ...run, callTool };
    }

    it('sends the defaults, and false only for a required yes/no input left out', async () => {
      const { callTool, exitCode } = await runTool(['find-orders']);

      expect(callTool).toHaveBeenCalledWith('find_orders', always);
      expect(exitCode).toBe(0);
    });

    it.each([
      [['--late'], { late: true }],
      [['--late', 'true'], { late: true }],
      [['--late', 'false'], { late: false }],
      [['--late=false'], { late: false }],
      [['--no-late'], { late: false }],
      [['--no-detailed'], { detailed: false }],
      [['--no-cache'], { noCache: true }],
      [['--limit', '5'], { limit: 5 }],
      [['--limit', '10abc'], { limit: 10 }],
      [['--notify'], { notify: true }],
      [['--min-price', '-1.5'], { minPrice: -1.5 }],
      [['--ids', '1', '2', '3'], { ids: [1, 2, 3] }],
      [['--tags', 'a', 'b'], { tags: ['a', 'b'] }],
      [['--step', 'shipped'], { step: 'shipped' }],
      [['--priority', '2'], { priority: 2 }],
      [['--filter', '{"city":"Oslo"}'], { filter: { city: 'Oslo' } }],
    ])('%j sends %j', async (args, expected) => {
      const { callTool } = await runTool(['find-orders', ...args]);

      expect(callTool).toHaveBeenCalledWith('find_orders', { ...always, ...expected });
    });

    it('takes only true or false for a yes/no option', async () => {
      const { callTool, exitCode, stderr } = await runTool(['find-orders', '--late', 'maybe']);

      expect(stderr).toContain('Expected true or false.');
      expect(exitCode).toBe(2);
      expect(callTool).not.toHaveBeenCalled();
    });

    it('lists how to say no in its help', async () => {
      const { stdout } = await runTool(['find-orders', '--help']);

      expect(stdout).toContain('--no-late');
      expect(stdout).toContain('Same as --late false');
    });

    const failure = { isError: true, content: [{ type: 'text', text: 'No such order' }], _meta: { code: 'TOOL_ERROR' } };

    it('prints the error of a tool on stdout and exits with 1', async () => {
      const { stdout, stderr, exitCode } = await runTool(['find-orders'], failure);

      expect(stdout).toBe('Error: No such order\n');
      expect(stderr).toBe('');
      expect(exitCode).toBe(1);
    });

    it('keeps the JSON document on stdout with --output json, also for an error', async () => {
      const { stdout, exitCode } = await runTool(['--output', 'json', 'find-orders'], failure);

      expect(JSON.parse(stdout)).toEqual(failure);
      expect(exitCode).toBe(1);
    });
  });

  describe('install', () => {
    let prefix: string;

    beforeEach(() => {
      prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'generated-cli-install-'));
      fs.mkdirSync(path.join(prefix, 'build'));
      fs.writeFileSync(path.join(prefix, 'build', 'test-app-cli.bundle.js'), '');
      fs.writeFileSync(path.join(prefix, 'build', 'package.json'), '{}');
      fs.writeFileSync(path.join(prefix, 'build', 'order.widget.tsx'), '');
    });

    afterEach(() => fs.rmSync(prefix, { recursive: true, force: true }));

    function install(options: Partial<CliEntryOptions>, execSync: jest.Mock) {
      const source = generateCliEntry(makeOptions(options)).replaceAll(
        'var SCRIPT_DIR = __dirname;',
        `var SCRIPT_DIR = ${JSON.stringify(path.join(prefix, 'build'))};`,
      );
      const args = ['install', '--prefix', prefix, '--bin-dir', path.join(prefix, 'bin')];
      return runGeneratedCli(source, args, { child_process: { execSync } });
    }

    it('copies the widgets and installs the packages next to the program', async () => {
      const execSync = jest.fn();
      const { exitCode } = await install({ nativeDeps: { npm: ['sharp'] } }, execSync);

      const appDir = path.join(prefix, 'apps', 'test-app');
      expect(exitCode).toBe(0);
      expect(fs.readdirSync(appDir)).toEqual(
        expect.arrayContaining(['order.widget.tsx', 'package.json', 'test-app-cli.bundle.js']),
      );
      expect(execSync.mock.calls.map(([command, options]) => [command.split(' --')[0], options.cwd])).toEqual([
        ['npm install', appDir],
        ['npm ls sharp', appDir],
      ]);
    });

    it("installs the packages of the build's own list, where the project's package.json is next to it", async () => {
      fs.writeFileSync(path.join(prefix, 'build', 'test-app.package.json'), '{"private":true}');
      const { exitCode } = await install({ packageFile: 'test-app.package.json' }, jest.fn());

      expect(exitCode).toBe(0);
      const list = fs.readFileSync(path.join(prefix, 'apps', 'test-app', 'package.json'), 'utf-8');
      expect(list).toBe('{"private":true}');
    });

    it('fails, and links nothing, when npm cannot install the packages', async () => {
      const execSync = jest.fn(() => {
        throw new Error('npm failed');
      });
      const { exitCode, stdout, stderr } = await install({}, execSync);

      expect(exitCode).toBe(1);
      expect(stderr).toContain('npm could not install the packages test-app needs');
      expect(stdout).not.toContain('Installed.');
      expect(fs.existsSync(path.join(prefix, 'bin'))).toBe(false);
    });

    it('runs no npm for a single executable, which holds its packages', async () => {
      const execSync = jest.fn();
      const { exitCode } = await install({ selfContained: true }, execSync);

      expect(exitCode).toBe(0);
      expect(execSync).not.toHaveBeenCalled();
    });
  });

  describe('prompt get <name> option registration (#382)', () => {
    it('registers .option() for every prompt arg on `prompt get` so Commander accepts --<arg> values', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          prompts: [
            {
              name: 'explain-calc',
              description: 'Explain the calc result',
              arguments: [
                { name: 'op', description: 'Operation', required: true },
                { name: 'a', description: 'Operand A', required: true },
                { name: 'b', description: 'Operand B', required: true },
              ],
            },
            {
              name: 'code-review',
              description: 'Review code',
              arguments: [
                { name: 'language', description: 'Language' },
                { name: 'code', description: 'Code to review', required: true },
              ],
            },
          ],
        }),
      }));

      // The `get` subcommand must declare each prompt arg as a Commander option,
      // otherwise `prompt get explain-calc --op add` is rejected with
      // "too many arguments for 'get'" (#382 round-2 regression).
      expect(source).toContain(".command('get <name>')");
      expect(source).toContain('"--op <value>"');
      expect(source).toContain('"--a <value>"');
      expect(source).toContain('"--b <value>"');
      expect(source).toContain('"--language <value>"');
      expect(source).toContain('"--code <value>"');
    });

    it('emits the kebab form for camelCase prompt arg names', () => {
      const source = generateCliEntry(makeOptions({
        schema: makeSchema({
          prompts: [
            {
              name: 'explain',
              description: 'Explain',
              arguments: [{ name: 'targetAudience', required: true }],
            },
          ],
        }),
      }));
      expect(source).toContain('"--target-audience <value>"');
    });

    it('produces valid JavaScript with no prompts (no option lines)', () => {
      const source = generateCliEntry(makeOptions({ schema: makeSchema({ prompts: [] }) }));
      expect(() => new Function(stripShebang(source))).not.toThrow();
    });
  });
});
