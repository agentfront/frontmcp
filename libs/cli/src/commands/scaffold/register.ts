import { Command } from 'commander';

import type { DeploymentTarget, PackageManager, RedisSetup, SkillsBundle } from './create.js';

export function registerScaffoldCommands(program: Command): void {
  program
    .command('create')
    .description('Scaffold a new FrontMCP project (interactive if name omitted)')
    .argument('[name]', 'Project name')
    .option('-y, --yes', 'Use defaults (non-interactive mode)')
    .option('--target <target>', 'Deployment target: node, vercel, lambda, cloudflare')
    .option('--redis <setup>', 'Redis setup: docker, existing, none (node target only)')
    .option('--pm <pm>', 'Package manager: npm, yarn, pnpm')
    .option('--cicd', 'Enable GitHub Actions CI/CD')
    .option('--no-cicd', 'Disable GitHub Actions CI/CD')
    .option('--nx', 'Scaffold an Nx monorepo instead of standalone project')
    .option('--skills <bundle>', 'Skills bundle: recommended, minimal, full, none (default: recommended)')
    .option('--discover', 'File-based registration: every file in src/tools is a tool, no list in the app')
    .action(
      async (
        name: string | undefined,
        options: {
          yes?: boolean;
          target?: string;
          redis?: string;
          pm?: string;
          cicd?: boolean;
          nx?: boolean;
          skills?: string;
          discover?: boolean;
        },
      ) => {
        const { runCreate } = await import('./create.js');
        await runCreate(name, {
          yes: options.yes,
          target: options.target as DeploymentTarget | undefined,
          redis: options.redis as RedisSetup | undefined,
          cicd: options.cicd,
          pm: options.pm as PackageManager | undefined,
          nx: options.nx,
          skills: options.skills as SkillsBundle | undefined,
          discover: options.discover,
        });
      },
    );
}
