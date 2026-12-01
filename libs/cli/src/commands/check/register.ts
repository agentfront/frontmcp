import { Option, type Command } from 'commander';

export function registerCheckCommands(program: Command): void {
  program
    .command('check')
    .description('Run publishing checks on the server and exit 1 when one fails (for CI)')
    .option('-e, --entry <path>', 'Entry file with the @FrontMcp() server (default: auto-detected)')
    .addOption(
      new Option('--fail-on <severity>', 'Lowest severity that fails the run (default: error)').choices([
        'error',
        'warning',
      ]),
    )
    .option('--json', 'Print the report as JSON')
    .action(async (options: { entry?: string; failOn?: 'error' | 'warning'; json?: boolean }) => {
      const { runCheck } = await import('./check.js');
      const configPath = (program.opts() as { config?: string }).config;
      await runCheck({ ...options, configPath });
    });
}
