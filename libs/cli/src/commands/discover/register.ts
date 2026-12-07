import type { Command } from 'commander';

export function registerDiscoverCommands(program: Command): void {
  program
    .command('discover')
    .description('Generate the file that registers the tools, resources and prompts found in the discover folders')
    .option('--check', 'Exit 1 when the generated file is out of date, without writing it (for CI)')
    .action(async (options: { check?: boolean }) => {
      const { runDiscover } = await import('./run-discover.js');
      const configPath = (program.opts() as { config?: string }).config;
      await runDiscover({ check: options.check, configPath });
    });
}
