import * as path from 'path';

import { readFile } from '@frontmcp/utils';

import { envOverlayFor, resolveConfig, type ResolvedFrontMcpConfig } from '../../config';
import { c } from '../../core/colors';
import { applyEnvOverlay, loadCommandEnv } from '../../shared/env';
import { resolveEntry } from '../../shared/fs';
import { listToolsOf, loadProjectServer, withoutLogFiles, type ProjectSdk } from '../../shared/project-server';
import { parseEvalSuite, type EvalProvider } from './eval-file';
import { runEvalSuite, type EvalCaseReport, type EvalModel, type EvalReport } from './runner';

export interface EvalOptions {
  file: string;
  entry?: string;
  provider?: EvalProvider;
  model?: string;
  minPassRate?: number;
  runs?: number;
  timeout?: number;
  json?: boolean;
  configPath?: string;
}

/** The environment variable each provider's API key is read from. */
export const PROVIDER_KEY_ENV: Record<EvalProvider, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
};

export type CreateEvalModel = (sdk: ProjectSdk, provider: EvalProvider, model: string) => EvalModel;

/** The project SDK's adapter for `provider`, with the key from the environment. */
export const createProviderModel: CreateEvalModel = (sdk, provider, model) => {
  const keyEnv = PROVIDER_KEY_ENV[provider];
  const apiKey = process.env[keyEnv];
  if (!apiKey) throw new Error(`Set ${keyEnv} in the environment to run evals with ${provider}.`);
  const Adapter = provider === 'openai' ? sdk.OpenAIAdapter : sdk.AnthropicAdapter;
  if (!Adapter) throw new Error(`The installed @frontmcp/sdk has no ${provider} adapter; upgrade it.`);
  return new Adapter({ model, apiKey }) as EvalModel;
};

/** `frontmcp eval <file>`: a model drives the server's tools for each case; exit code 1 under the minimum pass rate. */
export async function runEval(
  options: EvalOptions,
  createModel: CreateEvalModel = createProviderModel,
): Promise<EvalReport> {
  const cwd = process.cwd();
  if (options.json) console.log = console.info = console.debug = console.error;
  loadCommandEnv(cwd, 'eval', (message) => console.error(message));
  const resolved = await resolveConfig({ cwd, mode: 'eval', configPath: options.configPath });
  const restoreEnv = applyEnvOverlay(envOverlayFor(resolved.config, 'eval'));
  try {
    return await evalProject(options, resolved, createModel);
  } finally {
    restoreEnv();
  }
}

async function evalProject(
  options: EvalOptions,
  resolved: ResolvedFrontMcpConfig,
  createModel: CreateEvalModel,
): Promise<EvalReport> {
  const cwd = process.cwd();
  const projectDir = resolved.configSource === 'search' && resolved.configDir ? resolved.configDir : cwd;
  const entry = options.entry
    ? await resolveEntry(cwd, options.entry)
    : await resolveEntry(projectDir, resolved.config?.entry);

  const server = await loadProjectServer(entry, projectDir);
  const yaml = server.requireFromSdk('js-yaml') as { load(text: string): unknown };
  const filePath = path.resolve(cwd, options.file);
  const suite = parseEvalSuite(await readFile(filePath), path.basename(filePath), (text) => yaml.load(text));
  const provider = options.provider ?? suite.provider;
  const modelId = options.model ?? suite.model;
  if (!provider || !modelId) {
    throw new Error('Name the model with --provider openai|anthropic and --model, or provider and model in the file.');
  }
  const model = createModel(server.sdk, provider, modelId);
  const runs = options.runs ?? suite.runs ?? 1;
  if (!options.json) {
    console.log(`${c('cyan', '[eval]')} ${suite.cases.length} case(s) x ${runs} run(s) with ${provider} ${modelId}`);
  }

  const restoreLogs = withoutLogFiles();
  const client = await server.sdk.connect(server.serverConfig);
  try {
    const tools = (await listToolsOf(client)).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
    }));
    const report = await runEvalSuite(suite.cases, {
      model,
      client,
      tools,
      system: suite.system,
      runs,
      maxSteps: suite.maxSteps ?? 5,
      timeoutMs: options.timeout ?? suite.timeoutMs ?? 60_000,
      minPassRate: options.minPassRate ?? suite.minPassRate ?? 1,
      onCase: options.json ? undefined : printCase,
    });
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else printSummary(report);
    if (!report.ok) process.exitCode = 1;
    return report;
  } finally {
    await client.close().catch(() => undefined);
    restoreLogs();
  }
}

const percent = (rate: number) => `${Math.round(rate * 1000) / 10}%`;

function printCase(report: EvalCaseReport): void {
  const label = report.passed === report.runs ? c('green', 'pass') : c('red', 'fail');
  console.log(`${label} ${report.name}: ${report.passed}/${report.runs} (${percent(report.passRate)})`);
  const failures = new Set(report.results.flatMap((result) => result.failures));
  for (const failure of failures) console.log(`     ${c('gray', failure)}`);
}

function printSummary(report: EvalReport): void {
  const summary = `${report.passed}/${report.runs} runs passed (${percent(report.passRate)}), minimum ${percent(report.minPassRate)}`;
  console.log(report.ok ? c('green', `[eval] passed: ${summary}`) : c('red', `[eval] failed: ${summary}`));
}
