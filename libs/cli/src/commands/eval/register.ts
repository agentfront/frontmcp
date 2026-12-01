import { InvalidArgumentError, Option, type Command } from 'commander';

import { EVAL_PROVIDERS, parsePassRate, type EvalProvider } from './eval-file';

interface EvalFlags {
  entry?: string;
  provider?: EvalProvider;
  model?: string;
  minPassRate?: number;
  runs?: number;
  timeout?: number;
  json?: boolean;
}

function positiveInteger(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new InvalidArgumentError('Expected a positive whole number.');
  return parsed;
}

function passRate(value: string): number {
  try {
    return parsePassRate(value);
  } catch (error) {
    throw new InvalidArgumentError((error as Error).message);
  }
}

export function registerEvalCommands(program: Command): void {
  program
    .command('eval')
    .description('Run an eval suite: a model drives the server tools, and the pass rate can fail CI')
    .argument('<file>', 'Eval file (YAML or JSON): cases of a prompt and the tool calls expected')
    .option('-e, --entry <path>', 'Entry file with the @FrontMcp() server (default: auto-detected)')
    .addOption(
      new Option('--provider <provider>', 'Model provider (key from OPENAI_API_KEY or ANTHROPIC_API_KEY)').choices(
        EVAL_PROVIDERS,
      ),
    )
    .option('--model <id>', 'Model id, such as gpt-4.1 or claude-sonnet-4-6')
    .option(
      '--min-pass-rate <rate>',
      'Lowest overall pass rate that passes, 0-1 or a percentage (default: 1)',
      passRate,
    )
    .option('--runs <n>', 'Runs of each case (default: 1)', positiveInteger)
    .option('--timeout <ms>', 'Time each run may take (default: 60000)', positiveInteger)
    .option('--json', 'Print the report as JSON')
    .action(async (file: string, options: EvalFlags) => {
      const { runEval } = await import('./eval.js');
      const configPath = (program.opts() as { config?: string }).config;
      await runEval({ ...options, file, configPath });
    });
}
