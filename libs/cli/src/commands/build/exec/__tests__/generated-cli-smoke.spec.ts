/**
 * Smoke tests for the generated CLI entry source.
 * Validates that generateCliEntry() produces valid, well-structured JavaScript.
 */

import { generateCliEntry, type CliEntryOptions } from '../cli-runtime/generate-cli-entry';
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

interface GeneratedCliRun {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Run the generated CLI in this process, with stubs for its server and runtime modules, until it exits. */
async function runGeneratedCli(source: string, args: string[]): Promise<GeneratedCliRun> {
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
  try {
    const exitCode = await new Promise<number>((resolve) => {
      jest.spyOn(process, 'exit').mockImplementation(((code?: number) => resolve(code ?? 0)) as never);
      process.argv = ['node', 'test-app', ...args];
      const runtimeModule = { createElicitationHandler: () => undefined };
      const requireModule = (id: string) => (id.startsWith('./') ? runtimeModule : jest.requireActual(id));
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
      expect(source).toContain('"--include-archived"');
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

    it('should include parseInt coercion for integer fields', () => {
      const source = generateCliEntry(makeOptions({ schema: fullSchema }));
      expect(source).toContain('parseInt(v, 10)');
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
