import { createProgram } from '../program';

describe('createProgram', () => {
  it('should create a program named "frontmcp"', async () => {
    const program = await createProgram();
    expect(program.name()).toBe('frontmcp');
  });

  it('should have a version set from package.json', async () => {
    const program = await createProgram();
    expect(program.version()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('should register all top-level commands', async () => {
    const program = await createProgram();
    const names = program.commands.map((c) => c.name()).sort();
    expect(names).toEqual([
      'build',
      'check',
      'configure',
      'create',
      'dev',
      'discover',
      'doctor',
      // Issue #400 — `eject-mcp-config <client>` emits MCP-client snippets
      'eject-mcp-config',
      'eval',
      'inbox',
      'init',
      'inspector',
      'install',
      'list',
      'logs',
      'mcpb',
      'plugin',
      'registry',
      'restart',
      'service',
      'skills',
      'socket',
      'start',
      'status',
      'stop',
      'test',
      'uninstall',
      'upgrade',
    ]);
  });

  it('should parse build --target option', async () => {
    const program = await createProgram();
    program.exitOverride();
    // Prevent the action from running (we only test parsing)
    const buildCmd = program.commands.find((c) => c.name() === 'build');
    if (!buildCmd) throw new Error('Expected build command to exist');
    buildCmd.action(() => {
      /* no-op */
    });

    await program.parseAsync(['node', 'frontmcp', 'build', '--target', 'cli']);

    const opts = buildCmd.opts();
    expect(opts.target).toBe('cli');
  });

  it('should parse start with name and --port option', async () => {
    const program = await createProgram();
    program.exitOverride();
    const startCmd = program.commands.find((c) => c.name() === 'start');
    if (!startCmd) throw new Error('Expected start command to exist');
    let capturedName = '';
    startCmd.action((name: string) => {
      capturedName = name;
    });

    await program.parseAsync(['node', 'frontmcp', 'start', 'my-app', '--port', '3005']);

    expect(capturedName).toBe('my-app');
    expect(startCmd.opts().port).toBe(3005);
  });

  it('should parse test with --runInBand and --timeout', async () => {
    const program = await createProgram();
    program.exitOverride();
    const testCmd = program.commands.find((c) => c.name() === 'test');
    if (!testCmd) throw new Error('Expected test command to exist');
    testCmd.action(() => {
      /* no-op */
    });

    await program.parseAsync(['node', 'frontmcp', 'test', '--runInBand', '--timeout', '5000']);

    const opts = testCmd.opts();
    expect(opts.runInBand).toBe(true);
    expect(opts.timeout).toBe(5000);
  });

  it('should parse test --replay and the comma-separated --replay-ignore paths', async () => {
    const program = await createProgram();
    program.exitOverride();
    const testCmd = program.commands.find((c) => c.name() === 'test');
    if (!testCmd) throw new Error('Expected test command to exist');
    testCmd.action(() => {
      /* no-op */
    });

    await program.parseAsync([
      'node',
      'frontmcp',
      'test',
      '--replay',
      'calls.jsonl',
      '--replay-ignore',
      '**.at, **.id,',
    ]);

    const opts = testCmd.opts();
    expect(opts.replay).toBe('calls.jsonl');
    expect(opts.replayIgnore).toEqual(['**.at', '**.id']);
  });

  it('should parse logs with name and --follow --lines', async () => {
    const program = await createProgram();
    program.exitOverride();
    const logsCmd = program.commands.find((c) => c.name() === 'logs');
    if (!logsCmd) throw new Error('Expected logs command to exist');
    let capturedName = '';
    logsCmd.action((name: string) => {
      capturedName = name;
    });

    await program.parseAsync(['node', 'frontmcp', 'logs', 'my-app', '--follow', '--lines', '100']);

    expect(capturedName).toBe('my-app');
    const opts = logsCmd.opts();
    expect(opts.follow).toBe(true);
    expect(opts.lines).toBe(100);
  });

  it('accepts install --confirm-addons, which no longer has an effect, and leaves it out of the help', async () => {
    const program = await createProgram();
    program.exitOverride();
    const installCmd = program.commands.find((c) => c.name() === 'install');
    if (!installCmd) throw new Error('Expected install command to exist');
    installCmd.action(() => {
      /* no-op */
    });

    await program.parseAsync(['node', 'frontmcp', 'install', './app', '--confirm-addons']);

    expect(installCmd.opts().confirmAddons).toBe(true);
    expect(installCmd.helpInformation()).not.toContain('--confirm-addons');
    expect(installCmd.helpInformation()).toContain('--yes');
  });

  it('should exit with error for unknown commands', async () => {
    const program = await createProgram();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {} });

    await expect(program.parseAsync(['node', 'frontmcp', 'nonexistent'])).rejects.toThrow();
  });

  it('should exit via throw on --help (commander exitOverride)', async () => {
    const program = await createProgram();
    program.exitOverride();
    program.configureOutput({ writeOut: () => {} });

    await expect(program.parseAsync(['node', 'frontmcp', '--help'])).rejects.toThrow('(outputHelp)');
  });

  it('should exit via throw on --version (commander exitOverride)', async () => {
    const program = await createProgram();
    program.exitOverride();
    program.configureOutput({ writeOut: () => {} });

    await expect(program.parseAsync(['node', 'frontmcp', '--version'])).rejects.toThrow();
  });

  it('should parse build with --out-dir', async () => {
    const program = await createProgram();
    program.exitOverride();
    const buildCmd = program.commands.find((c) => c.name() === 'build');
    if (!buildCmd) throw new Error('Expected build command to exist');
    buildCmd.action(() => {
      /* no-op */
    });

    await program.parseAsync(['node', 'frontmcp', 'build', '--out-dir', 'custom-dist']);

    expect(buildCmd.opts().outDir).toBe('custom-dist');
  });
});
