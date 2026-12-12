import { type Command } from 'commander';

export function registerUpgradeCommands(program: Command): void {
  program
    .command('upgrade')
    .description('Move every FrontMCP package to one version and apply the automatic fixes for its breaking changes')
    .option('--to <version>', 'Version, or npm dist-tag of frontmcp, to move to (default: latest)')
    .option('--dry-run', 'Print the packages, automatic fixes and changes to make by hand, and change nothing')
    .option(
      '--guide',
      'Print the upgrade guide (Markdown) this CLI ships, for you or a coding agent, and change nothing',
    )
    .action(async (options: { to?: string; dryRun?: boolean; guide?: boolean }) => {
      const { runUpgradeCommand } = await import('./upgrade.js');
      await runUpgradeCommand(options);
    });
}
