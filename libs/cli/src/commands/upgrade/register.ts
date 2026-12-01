import { type Command } from 'commander';

export function registerUpgradeCommands(program: Command): void {
  program
    .command('upgrade')
    .description('Move every FrontMCP package to one version and apply the codemods for its breaking changes')
    .option('--to <version>', 'Version, or npm dist-tag of frontmcp, to move to (default: latest)')
    .option('--dry-run', 'Print the packages, codemod changes and entries to read, and change nothing')
    .action(async (options: { to?: string; dryRun?: boolean }) => {
      const { runUpgradeCommand } = await import('./upgrade.js');
      await runUpgradeCommand(options);
    });
}
