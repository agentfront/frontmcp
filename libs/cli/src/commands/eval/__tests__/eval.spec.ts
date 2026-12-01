import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { ProjectSdk } from '../../../shared/project-server';
import { createProviderModel, runEval, type CreateEvalModel } from '../eval';
import type { EvalModel } from '../runner';

const loadProjectServer = jest.fn();
jest.mock('../../../shared/project-server', () => ({
  ...jest.requireActual('../../../shared/project-server'),
  loadProjectServer: (...args: unknown[]) => loadProjectServer(...args),
}));

const callTool = jest.fn(async (_name: string, args?: Record<string, unknown>) => ({
  content: [{ type: 'text', text: String(Number(args?.['a']) + Number(args?.['b'])) }],
}));
const connect = jest.fn(async () => ({
  listTools: async () => [{ name: 'add', description: 'Add two numbers', inputSchema: { type: 'object' } }],
  listResources: async () => ({}),
  listResourceTemplates: async () => ({}),
  listPrompts: async () => ({}),
  callTool,
  close: async () => undefined,
}));

/** Calls add with the numbers in the prompt, or answers without a tool when the prompt has none. */
const scriptedModel: EvalModel = {
  async completion({ messages }) {
    const numbers = String(messages[0].content).match(/\d+/g)?.map(Number);
    if (!numbers || messages.length > 1) return { content: 'done' };
    return { content: null, toolCalls: [{ id: 'call-1', name: 'add', arguments: { a: numbers[0], b: numbers[1] } }] };
  },
};

const suiteYaml = `provider: anthropic
model: claude-sonnet-4-6
cases:
  - name: adds
    prompt: What is 2 + 3?
    expect: { tool: add, args: { a: 2, b: 3 }, resultContains: "5" }
  - name: no numbers
    prompt: Add something
    expect: { tool: add }
`;

describe('frontmcp eval', () => {
  let projectDir: string;
  let logSpy: jest.SpyInstance;
  let writeSpy: jest.SpyInstance;
  const { log, info, debug } = console;
  const noColorBefore = process.env['NO_COLOR'];
  const createModel = jest.fn<EvalModel, Parameters<CreateEvalModel>>(() => scriptedModel);

  beforeEach(() => {
    process.env['NO_COLOR'] = '1';
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-eval-'));
    fs.mkdirSync(path.join(projectDir, 'src'));
    fs.writeFileSync(path.join(projectDir, 'src', 'main.ts'), 'export default {};\n');
    fs.writeFileSync(path.join(projectDir, 'suite.yaml'), suiteYaml);
    jest.spyOn(process, 'cwd').mockReturnValue(projectDir);
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    writeSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    process.exitCode = undefined;
    loadProjectServer.mockResolvedValue({
      sdk: { connect } as unknown as ProjectSdk,
      serverConfig: { name: 'server' },
      requireFromSdk: (id: string) => require(id),
    });
  });

  afterEach(() => {
    Object.assign(console, { log, info, debug });
    if (noColorBefore === undefined) delete process.env['NO_COLOR'];
    else process.env['NO_COLOR'] = noColorBefore;
    jest.restoreAllMocks();
    createModel.mockClear();
    fs.rmSync(projectDir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('runs the suite against the server in process and exits 1 under the minimum pass rate', async () => {
    const report = await runEval({ file: 'suite.yaml' }, createModel);
    expect(createModel).toHaveBeenCalledWith(expect.anything(), 'anthropic', 'claude-sonnet-4-6');
    expect(connect).toHaveBeenCalledWith({ name: 'server' });
    expect(callTool).toHaveBeenCalledWith('add', { a: 2, b: 3 });
    expect(report).toMatchObject({ ok: false, passed: 1, runs: 2, passRate: 0.5, minPassRate: 1 });
    expect(process.exitCode).toBe(1);
    const printed = logSpy.mock.calls.map((call) => call[0]).join('\n');
    expect(printed).toContain('adds: 1/1 (100%)');
    expect(printed).toContain('no numbers: 0/1 (0%)');
    expect(printed).toContain('expected a call to add; tools called: none');
    expect(printed).toContain('[eval] failed: 1/2 runs passed (50%), minimum 100%');
  });

  it('takes --provider, --model, --runs and --min-pass-rate over the file', async () => {
    const report = await runEval(
      { file: 'suite.yaml', provider: 'openai', model: 'gpt-4.1', runs: 2, minPassRate: 0.5 },
      createModel,
    );
    expect(createModel).toHaveBeenCalledWith(expect.anything(), 'openai', 'gpt-4.1');
    expect(report).toMatchObject({ ok: true, passed: 2, runs: 4, minPassRate: 0.5 });
    expect(process.exitCode).toBeUndefined();
  });

  it('prints only the JSON report on stdout with --json', async () => {
    await runEval({ file: 'suite.yaml', json: true }, createModel);
    expect(logSpy).not.toHaveBeenCalled();
    const printed = JSON.parse(String(writeSpy.mock.calls[0][0]));
    expect(printed).toMatchObject({
      ok: false,
      passRate: 0.5,
      cases: [{ name: 'adds', passRate: 1 }, { name: 'no numbers' }],
    });
  });

  it('runs the server with env.shared from frontmcp.config, then removes it', async () => {
    const config = {
      name: 'calc',
      deployments: [{ target: 'node' }],
      env: { shared: { EVAL_SERVICE_URL: 'https://calc.example.com' } },
    };
    fs.writeFileSync(path.join(projectDir, 'frontmcp.config.json'), JSON.stringify(config));
    let seen: string | undefined;
    callTool.mockImplementationOnce(async () => {
      seen = process.env['EVAL_SERVICE_URL'];
      return { content: [{ type: 'text', text: '5' }] };
    });
    await runEval({ file: 'suite.yaml' }, createModel);
    expect(seen).toBe('https://calc.example.com');
    expect(process.env['EVAL_SERVICE_URL']).toBeUndefined();
  });

  it('needs a provider and a model', async () => {
    fs.writeFileSync(
      path.join(projectDir, 'suite.json'),
      JSON.stringify({ cases: [{ name: 'x', prompt: 'y', expect: { tool: 'add' } }] }),
    );
    await expect(runEval({ file: 'suite.json' }, createModel)).rejects.toThrow(
      '--provider openai|anthropic and --model',
    );
  });
});

describe('createProviderModel', () => {
  const OpenAIAdapter = jest.fn();
  const sdk = { OpenAIAdapter } as unknown as ProjectSdk;
  const keysBefore = {
    OPENAI_API_KEY: process.env['OPENAI_API_KEY'],
    ANTHROPIC_API_KEY: process.env['ANTHROPIC_API_KEY'],
  };

  afterEach(() => {
    for (const [name, value] of Object.entries(keysBefore)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("builds the SDK's adapter with the key from the environment", () => {
    process.env['OPENAI_API_KEY'] = 'test-key-value';
    createProviderModel(sdk, 'openai', 'gpt-4.1');
    expect(OpenAIAdapter).toHaveBeenCalledWith({ model: 'gpt-4.1', apiKey: 'test-key-value' });
  });

  it('names the variable to set, without a value, when the key is missing', () => {
    delete process.env['OPENAI_API_KEY'];
    expect(() => createProviderModel(sdk, 'openai', 'gpt-4.1')).toThrow(
      'Set OPENAI_API_KEY in the environment to run evals with openai.',
    );
    process.env['ANTHROPIC_API_KEY'] = 'test-key-value';
    expect(() => createProviderModel(sdk, 'anthropic', 'claude-sonnet-4-6')).toThrow(
      'The installed @frontmcp/sdk has no anthropic adapter',
    );
  });
});
