import { createProgram } from '../program';

describe('customizeHelp', () => {
  async function getHelpOutput(): Promise<string> {
    const program = await createProgram();
    // Capture help text without exiting
    let output = '';
    program.configureOutput({ writeOut: (str) => (output += str) });
    program.outputHelp();
    return output;
  }

  it('should contain "Getting Started" section header', async () => {
    const help = await getHelpOutput();
    expect(help).toContain('Getting Started');
  });

  it('should contain "Development" section header', async () => {
    const help = await getHelpOutput();
    expect(help).toContain('Development');
  });

  it('should contain "Process Manager" section header', async () => {
    const help = await getHelpOutput();
    expect(help).toContain('Process Manager');
  });

  it('should contain "Package Manager" section header', async () => {
    const help = await getHelpOutput();
    expect(help).toContain('Package Manager');
  });

  it('should contain "Skills" section header', async () => {
    const help = await getHelpOutput();
    expect(help).toContain('Skills');
  });

  it('should place "socket" after Process Manager header', async () => {
    const help = await getHelpOutput();
    const pmIdx = help.indexOf('Process Manager');
    const socketIdx = help.indexOf('socket');
    expect(pmIdx).toBeGreaterThan(-1);
    expect(socketIdx).toBeGreaterThan(-1);
    expect(socketIdx).toBeGreaterThan(pmIdx);
  });

  it('should show the MCP Registry subcommands inline under their own header', async () => {
    const help = await getHelpOutput();
    const registryIdx = help.indexOf('MCP Registry');
    expect(registryIdx).toBeGreaterThan(-1);
    expect(help.indexOf('registry keygen')).toBeGreaterThan(registryIdx);
    expect(help).toContain('registry publish');
    expect(help).toContain('registry status');
    expect(help).toContain('frontmcp registry publish --dry-run');
  });

  it('should show skills subcommands inline', async () => {
    const help = await getHelpOutput();
    expect(help).toContain('skills search');
    expect(help).toContain('skills list');
    expect(help).toContain('skills install');
    expect(help).toContain('skills read');
  });

  it('should list all commands in help output', async () => {
    const help = await getHelpOutput();
    // Strip ANSI escape codes before line matching

    // eslint-disable-next-line no-control-regex -- ANSI escape sequences start with ESC (0x1b) by definition
    const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
    const helpLines = help.split(/\r?\n/).map((l) => stripAnsi(l).trim());

    const hasCommandLine = (cmd: string) => helpLines.some((line) => line === cmd || line.startsWith(cmd + ' '));

    const expectedCommands = [
      'dev',
      'build',
      'test',
      'init',
      'doctor',
      'upgrade',
      'inspector',
      'create',
      'socket',
      'start',
      'stop',
      'restart',
      'status',
      'list',
      'logs',
      'service',
      'install',
      'uninstall',
      'configure',
      'skills search',
      'skills list',
      'skills install',
      'skills read',
      'registry keygen',
      'registry publish',
      'registry status',
    ];

    for (const cmd of expectedCommands) {
      if (!hasCommandLine(cmd)) {
        fail(`Help output missing command '${cmd}'`);
      }
    }
  });

  it('should contain Examples section', async () => {
    const help = await getHelpOutput();
    expect(help).toContain('Examples');
    expect(help).toContain('frontmcp dev');
    expect(help).toContain('frontmcp build --target node');
  });

  it('should contain discoverability footer', async () => {
    const help = await getHelpOutput();
    expect(help).toContain('frontmcp <command> --help');
  });

  it('should show the improved description', async () => {
    const help = await getHelpOutput();
    expect(help).toContain('Build, test, and deploy MCP servers with FrontMCP');
  });

  it('should show subcommand help for build', async () => {
    const program = await createProgram();
    const buildCmd = program.commands.find((c) => c.name() === 'build');
    if (!buildCmd) throw new Error('Expected build command to exist');
    let output = '';
    buildCmd.configureOutput({ writeOut: (str) => (output += str) });
    buildCmd.outputHelp();
    expect(output).toContain('--target');
    expect(output).toContain('--js');
    expect(output).toContain('--out-dir');
  });
});

describe('per-command help', () => {
  async function helpFor(args: string[]): Promise<string> {
    const program = await createProgram(process.cwd(), ['node', 'frontmcp', ...args]);
    let output = '';
    const apply = (cmd: import('commander').Command): void => {
      cmd.exitOverride();
      cmd.configureOutput({ writeOut: (str) => (output += str), writeErr: (str) => (output += str) });
      cmd.commands.forEach(apply);
    };
    apply(program);
    await program.parseAsync(['node', 'frontmcp', ...args]).catch(() => undefined);
    return output;
  }

  it('prints the subcommand usage for `plugin install --help`, not the top-level help', async () => {
    const help = await helpFor(['plugin', 'install', '--help']);
    expect(help).toContain('Usage: frontmcp plugin install');
    expect(help).not.toContain('Getting Started');
    expect(help).not.toContain('Examples');
  });

  it('prints the command usage for `dev --help`', async () => {
    const help = await helpFor(['dev', '--help']);
    expect(help).toContain('Usage: frontmcp dev');
    expect(help).toContain('--stdio');
    expect(help).not.toContain('Getting Started');
  });
});
