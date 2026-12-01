import type { Command } from 'commander';

import { c } from './colors';
import { isCommandHidden, isProjectCommand } from './project-commands';

interface CommanderArgument {
  name(): string;
  required: boolean;
}

// commander v13 exposes registered arguments on the private `_args` property.
// Newer (v14+) versions expose `registeredArguments`; prefer that when present.
function getArgs(cmd: Command): CommanderArgument[] {
  const fromNewApi = (cmd as unknown as { registeredArguments?: CommanderArgument[] }).registeredArguments;
  if (fromNewApi) return fromNewApi;
  return ((cmd as unknown as { _args?: CommanderArgument[] })._args ?? []) as CommanderArgument[];
}

/**
 * Command groups in display order, mapped to the command names they contain.
 * The `SUBCOMMAND_GROUPS` commands are handled separately to show subcommands inline.
 */
const GROUPS: [label: string, commands: string[]][] = [
  ['Getting Started', ['create', 'init', 'doctor', 'upgrade']],
  ['Development', ['dev', 'build', 'test', 'check', 'eval', 'inspector', 'inbox']],
  ['Process Manager', ['start', 'stop', 'restart', 'status', 'list', 'logs', 'socket', 'service']],
  ['Package Manager', ['install', 'uninstall', 'configure']],
];

/** Commands whose subcommands are listed inline under their own header, e.g. "skills search <query>". */
const SUBCOMMAND_GROUPS: [label: string, command: string][] = [
  ['Skills', 'skills'],
  ['MCP Registry', 'registry'],
];

const EXAMPLES: string[] = [
  'npx frontmcp create my-mcp              # Scaffold a new project',
  'frontmcp dev                             # Start dev server with hot-reload',
  'frontmcp build --target node             # Build for Node.js deployment',
  'frontmcp start my-app --port 3005        # Start managed server',
  'frontmcp install @company/my-mcp         # Install from npm registry',
  'frontmcp skills search "openapi"         # Find skills in catalog',
  'frontmcp registry publish --dry-run      # Preview the MCP Registry listing',
  'frontmcp upgrade --dry-run               # Preview moving to the latest FrontMCP',
];

/** Format a top-level command line with cyan name and dim arg placeholders. */
function formatCommandLine(sub: Command, padWidth: number): string {
  const argsList = getArgs(sub);
  const rawName = sub.name();
  const rawArgs = argsList.map((a) => (a.required ? `<${a.name()}>` : `[${a.name()}]`)).join(' ');
  const rawTerm = rawArgs ? `${rawName} ${rawArgs}` : rawName;

  const name = c('cyan', rawName);
  const args = argsList.map((a) => c('dim', a.required ? `<${a.name()}>` : `[${a.name()}]`)).join(' ');
  const term = args ? `${name} ${args}` : name;

  const padding = ' '.repeat(Math.max(2, padWidth - rawTerm.length + 2));
  return `  ${term}${padding}${sub.description()}`;
}

/** The "<parent> <subname> <args>" term of an inline subcommand, without colors. */
function subcommandTerm(parent: Command, sub: Command): string {
  const rawArgs = getArgs(sub)
    .map((a) => (a.required ? `<${a.name()}>` : `[${a.name()}]`))
    .join(' ');
  return rawArgs ? `${parent.name()} ${sub.name()} ${rawArgs}` : `${parent.name()} ${sub.name()}`;
}

/** Format an inline subcommand as "<parent> <subname> <args>". */
function formatSubcommandLine(parent: Command, sub: Command, padWidth: number): string {
  const argsList = getArgs(sub);
  const rawTerm = subcommandTerm(parent, sub);

  const prefix = c('cyan', `${parent.name()} ${sub.name()}`);
  const args = argsList.map((a) => c('dim', a.required ? `<${a.name()}>` : `[${a.name()}]`)).join(' ');
  const term = args ? `${prefix} ${args}` : prefix;

  const padding = ' '.repeat(Math.max(2, padWidth - rawTerm.length + 2));
  return `  ${term}${padding}${sub.description()}`;
}

/**
 * Apply custom help formatting to the top-level program so that
 * `frontmcp --help` groups commands under section headers, shows skills
 * subcommands inline, and appends a concise Examples block.
 */
export function customizeHelp(program: Command): void {
  program.configureHelp({
    formatHelp(cmd, helper) {
      let termWidth = helper.padWidth(cmd, helper);
      const lines: string[] = [];

      // Adjust padWidth to account for inline subcommand terms (e.g. "skills search <query>")
      const allCommands = helper.visibleCommands(cmd);
      const subcommandGroups = SUBCOMMAND_GROUPS.flatMap(([label, name]) => {
        const parent = allCommands.find((c) => c.name() === name);
        return parent ? [{ label, parent, subs: helper.visibleCommands(parent) }] : [];
      });
      for (const { parent, subs } of subcommandGroups) {
        for (const sub of subs) {
          termWidth = Math.max(termWidth, subcommandTerm(parent, sub).length);
        }
      }

      // Description
      const desc = helper.commandDescription(cmd);
      if (desc) lines.push(desc, '');

      // Usage
      lines.push(c('bold', 'Usage'));
      lines.push(`  ${helper.commandUsage(cmd)}`, '');

      // Grouped commands
      for (const [label, names] of GROUPS) {
        const matching = names.map((n) => allCommands.find((c) => c.name() === n)).filter(Boolean) as Command[];
        if (matching.length === 0) continue;

        lines.push(c('bold', label));
        for (const sub of matching) {
          lines.push(formatCommandLine(sub, termWidth));
        }
        lines.push('');
      }

      // Skills, MCP Registry — show subcommands inline
      for (const { label, parent, subs } of subcommandGroups) {
        if (subs.length === 0) continue;
        lines.push(c('bold', label));
        for (const sub of subs) {
          lines.push(formatSubcommandLine(parent, sub, termWidth));
        }
        lines.push('');
      }

      // Project commands (registered via cli.commands in frontmcp.config).
      // Hide commands marked with `hidden: true`.
      const projectCommands = allCommands.filter((sc) => isProjectCommand(sc) && !isCommandHidden(sc));
      if (projectCommands.length > 0) {
        lines.push(c('bold', 'Project Commands'));
        for (const sub of projectCommands) {
          lines.push(formatCommandLine(sub, termWidth));
        }
        lines.push('');
      }

      // Other commands not in any group
      const renderedNames = new Set([
        ...GROUPS.flatMap(([, names]) => names),
        ...SUBCOMMAND_GROUPS.map(([, name]) => name),
      ]);
      const other = allCommands.filter((sc) => !renderedNames.has(sc.name()) && !isProjectCommand(sc));
      if (other.length > 0) {
        lines.push(c('bold', 'Other'));
        for (const sub of other) {
          lines.push(formatCommandLine(sub, termWidth));
        }
        lines.push('');
      }

      // Global options
      const opts = helper.visibleOptions(cmd);
      if (opts.length > 0) {
        lines.push(c('bold', 'Options'));
        for (const opt of opts) {
          const term = helper.optionTerm(opt);
          const padding = ' '.repeat(Math.max(2, termWidth - term.length + 2));
          lines.push(`  ${term}${padding}${helper.optionDescription(opt)}`);
        }
        lines.push('');
      }

      return lines.join('\n');
    },
  });

  program.addHelpText('after', () => {
    const lines = [
      c('bold', 'Examples'),
      ...EXAMPLES.map((ex) => `  ${ex}`),
      '',
      c('dim', `Use ${c('cyan', 'frontmcp <command> --help')} for detailed usage of any command.`),
      '',
    ];
    return '\n' + lines.join('\n');
  });
}
