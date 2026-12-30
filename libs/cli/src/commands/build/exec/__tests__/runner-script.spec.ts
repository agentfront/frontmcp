import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateRunnerScript, sanitizeHttpPath, sanitizeVersionRange } from '../runner-script';
import { type FrontmcpExecConfig } from '../config';

const { engines } = jest.requireActual<{ engines: { node: string } }>('../../../../../package.json');
const cliMinNodeMajor = engines.node.match(/\d+/)?.[0];

describe('runner-script', () => {
  describe('generateRunnerScript', () => {
    it('should generate a valid bash script', () => {
      const config: FrontmcpExecConfig = {
        name: 'test-app',
        version: '1.0.0',
      };

      const script = generateRunnerScript(config);

      expect(script).toContain('#!/usr/bin/env bash');
      expect(script).toContain('set -euo pipefail');
      expect(script).toContain('test-app');
      expect(script).toContain('test-app.bundle.js');
    });

    it('should check for Node.js', () => {
      const config: FrontmcpExecConfig = {
        name: 'my-server',
        nodeVersion: '>=22.0.0',
      };

      const script = generateRunnerScript(config);
      expect(script).toContain('command -v node');
      expect(script).toContain('22');
    });

    it('should load .env if present', () => {
      const config: FrontmcpExecConfig = { name: 'app' };
      const script = generateRunnerScript(config);
      expect(script).toContain('.env');
      expect(script).toContain('source');
    });

    it('should execute the bundle with node', () => {
      const config: FrontmcpExecConfig = { name: 'app' };
      const script = generateRunnerScript(config);
      expect(script).toContain('exec node');
      expect(script).toContain('app.bundle.js');
    });
  });

  describe('generateRunnerScript (CLI mode)', () => {
    it('should dispatch to CLI bundle when cliMode is true', () => {
      const config: FrontmcpExecConfig = { name: 'my-app' };
      const script = generateRunnerScript(config, true);

      expect(script).toContain('my-app-cli.bundle.js');
      expect(script).not.toContain('BUNDLE="${SCRIPT_DIR}/my-app.bundle.js"');
    });

    it('should include --target cli in comment when cliMode is true', () => {
      const config: FrontmcpExecConfig = { name: 'my-app' };
      const script = generateRunnerScript(config, true);

      expect(script).toContain('CLI Executable');
      expect(script).toContain('--target cli');
    });

    it('should use server bundle when cliMode is false', () => {
      const config: FrontmcpExecConfig = { name: 'my-app' };
      const script = generateRunnerScript(config, false);

      expect(script).toContain('my-app.bundle.js');
      expect(script).not.toContain('my-app-cli.bundle.js');
    });
  });

  describe('generateRunnerScript (SEA mode)', () => {
    it('should reference binary name in SEA server mode', () => {
      const config: FrontmcpExecConfig = { name: 'my-app' };
      const script = generateRunnerScript(config, false, true);

      expect(script).toContain('my-app-bin');
      expect(script).not.toContain('command -v node');
    });

    it('should reference cli binary in SEA CLI mode', () => {
      const config: FrontmcpExecConfig = { name: 'my-app' };
      const script = generateRunnerScript(config, true, true);

      expect(script).toContain('my-app-cli-bin');
    });

    it('should include --target node in comment for SEA mode', () => {
      const config: FrontmcpExecConfig = { name: 'my-app' };
      const script = generateRunnerScript(config, false, true);

      expect(script).toContain('--target node');
      expect(script).toContain('single executable');
    });

    it('should load .env in SEA mode', () => {
      const config: FrontmcpExecConfig = { name: 'my-app' };
      const script = generateRunnerScript(config, false, true);

      expect(script).toContain('.env');
      expect(script).toContain('source');
    });

    it('should check binary exists in SEA mode', () => {
      const config: FrontmcpExecConfig = { name: 'my-app' };
      const script = generateRunnerScript(config, false, true);

      expect(script).toContain('Binary not found');
    });

    it('should not check for Node.js in SEA mode', () => {
      const config: FrontmcpExecConfig = { name: 'my-app' };
      const script = generateRunnerScript(config, false, true);

      expect(script).not.toContain('command -v node');
      expect(script).not.toContain('NODE_MAJOR');
    });

    it('should exec binary directly in SEA mode', () => {
      const config: FrontmcpExecConfig = { name: 'my-app' };
      const script = generateRunnerScript(config, false, true);

      expect(script).toContain('exec "${BINARY}"');
      expect(script).not.toContain('exec node');
    });
  });

  // #448 / #451 — the node-target runner now honors `--stdio`: it exports
  // FRONTMCP_STDIO=1 (so the @FrontMcp decorator serves over stdio instead of
  // binding a TCP port) and execs the bundle/binary. CLI-mode runners delegate
  // `--stdio` to the CLI bundle's own parser instead.
  describe('generateRunnerScript (--stdio)', () => {
    it('routes --stdio to FRONTMCP_STDIO=1 in the JS server runner', () => {
      const config: FrontmcpExecConfig = { name: 'demo', version: '0.1.0' };
      const script = generateRunnerScript(config, /* cliMode */ false, /* seaMode */ false);
      expect(script).toContain('--stdio)');
      expect(script).toContain('export FRONTMCP_STDIO=1');
    });

    it('routes --stdio to FRONTMCP_STDIO=1 in the SEA server runner', () => {
      const config: FrontmcpExecConfig = { name: 'demo', version: '0.1.0' };
      const script = generateRunnerScript(config, /* cliMode */ false, /* seaMode */ true);
      expect(script).toContain('--stdio)');
      expect(script).toContain('export FRONTMCP_STDIO=1');
    });

    it('documents --stdio in the server runner --help output', () => {
      const config: FrontmcpExecConfig = { name: 'demo', version: '0.1.0' };
      const script = generateRunnerScript(config, false, false);
      expect(script).toMatch(/--stdio.*stdin\/stdout JSON-RPC/i);
    });

    it('notes --stdio as an allowed exception in the rejection message', () => {
      const config: FrontmcpExecConfig = { name: 'demo' };
      const script = generateRunnerScript(config, false, false);
      expect(script).toContain('except --stdio');
    });

    it('does NOT add a --stdio interceptor in CLI mode (the CLI bundle parses it)', () => {
      const config: FrontmcpExecConfig = { name: 'demo' };
      const cliScript = generateRunnerScript(config, /* cliMode */ true, /* seaMode */ false);
      expect(cliScript).not.toContain('--stdio)');
      expect(cliScript).not.toContain('export FRONTMCP_STDIO=1');
    });
  });

  describe('extractMinMajor fallback', () => {
    it("should default min Node major to the CLI's engines.node when version has no digits", () => {
      const config: FrontmcpExecConfig = { name: 'app', nodeVersion: 'latest' };
      const script = generateRunnerScript(config);
      expect(script).toContain(`-lt "${cliMinNodeMajor}"`);
    });

    it('should extract min major from nodeVersion string', () => {
      const config: FrontmcpExecConfig = { name: 'app', nodeVersion: '>=20.0.0' };
      const script = generateRunnerScript(config);
      expect(script).toContain('-lt "20"');
    });

    // #377 — node-target runner used to silently boot the HTTP server when
    // invoked with `--help`. Server runners now intercept --help/--version/
    // --print-manifest and reject other flags up front.
    describe('node-target --help interception', () => {
      it('intercepts --help in JS-mode server runner', () => {
        const config: FrontmcpExecConfig = { name: 'demo', version: '0.1.0' };
        const script = generateRunnerScript(config, /* cliMode */ false, /* seaMode */ false);
        expect(script).toContain('case "${1:-}"');
        expect(script).toContain('-h|--help)');
        expect(script).toContain('--version)');
        expect(script).toContain('--print-manifest)');
        expect(script).toContain('demo v0.1.0');
      });

      it('intercepts --help in SEA-mode server runner', () => {
        const config: FrontmcpExecConfig = { name: 'demo', version: '0.1.0' };
        const script = generateRunnerScript(config, /* cliMode */ false, /* seaMode */ true);
        expect(script).toContain('-h|--help)');
        expect(script).toContain('--print-manifest)');
      });

      it('rejects other --flags with a guiding error and exit 2', () => {
        const config: FrontmcpExecConfig = { name: 'demo' };
        const script = generateRunnerScript(config, /* cliMode */ false, /* seaMode */ false);
        expect(script).toContain('--*)');
        expect(script).toContain('exit 2');
        expect(script).toContain('build with --target cli');
      });

      it('does NOT intercept flags in CLI-mode runner (CLI bundle has its own parser)', () => {
        const config: FrontmcpExecConfig = { name: 'demo' };
        const cliScript = generateRunnerScript(config, /* cliMode */ true, /* seaMode */ false);
        expect(cliScript).not.toContain('-h|--help)');
      });
    });
  });

  describe('transport.http.path (#642)', () => {
    it('exports FRONTMCP_HTTP_ENTRY_PATH in the node runner', () => {
      const script = generateRunnerScript({ name: 'demo', httpEntryPath: '/api/mcp' });
      expect(script).toContain('FRONTMCP_HTTP_ENTRY_PATH="${FRONTMCP_HTTP_ENTRY_PATH:-/api/mcp}"');
    });

    it('exports it in the SEA runner too', () => {
      const script = generateRunnerScript({ name: 'demo', httpEntryPath: '/api/mcp' }, false, true);
      expect(script).toContain('FRONTMCP_HTTP_ENTRY_PATH="${FRONTMCP_HTTP_ENTRY_PATH:-/api/mcp}"');
    });

    it('does not touch the CLI runner or a config without a path', () => {
      expect(generateRunnerScript({ name: 'demo', httpEntryPath: '/x' }, true)).not.toContain('FRONTMCP_HTTP_ENTRY_PATH');
      expect(generateRunnerScript({ name: 'demo' })).not.toContain('FRONTMCP_HTTP_ENTRY_PATH');
    });

    it('scrubs characters that could break out of the shell string', () => {
      expect(sanitizeHttpPath('/a";rm -rf ~;"/b$(x)')).toBe('/a__rm_-rf_~__/b__x_');
      const script = generateRunnerScript({ name: 'demo', httpEntryPath: '/a";touch pwned;"' });
      expect(script).not.toContain('touch pwned;"');
    });

    it('the generated runner hands the path to the bundle, and an explicit env var wins', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-path-'));
      try {
        fs.writeFileSync(
          path.join(dir, 'demo.bundle.js'),
          "process.stdout.write(String(process.env.FRONTMCP_HTTP_ENTRY_PATH));",
        );
        const runner = path.join(dir, 'demo');
        fs.writeFileSync(runner, generateRunnerScript({ name: 'demo', httpEntryPath: '/api/mcp' }), { mode: 0o755 });
        const env = { ...process.env, HOME: dir } as NodeJS.ProcessEnv;
        delete env['FRONTMCP_HTTP_ENTRY_PATH'];
        expect(execFileSync(runner, [], { env }).toString()).toBe('/api/mcp');
        expect(execFileSync(runner, [], { env: { ...env, FRONTMCP_HTTP_ENTRY_PATH: '/custom' } }).toString()).toBe(
          '/custom',
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });
  it.each([
    ['server', false],
    ['CLI', true],
  ])('the %s runner finds its bundle when it is called through symlinks', (_kind, cliMode) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-link-')));
    try {
      for (const folder of ['app', 'bin', 'other']) fs.mkdirSync(path.join(dir, folder));
      fs.writeFileSync(path.join(dir, 'app', `demo${cliMode ? '-cli' : ''}.bundle.js`), 'console.log("started");');
      fs.writeFileSync(path.join(dir, 'app', 'demo'), generateRunnerScript({ name: 'demo' }, cliMode), { mode: 0o755 });
      fs.symlinkSync('../app/demo', path.join(dir, 'bin', 'demo'));
      fs.symlinkSync(path.join(dir, 'bin', 'demo'), path.join(dir, 'other', 'demo'));

      const run = execFileSync(path.join(dir, 'other', 'demo'), [], { cwd: os.tmpdir(), env: { ...process.env, HOME: dir } });

      expect(run.toString()).toBe('started\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs the bundle beside a symlink to the runner, with the .env there', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runner-beside-')));
    try {
      for (const folder of ['app', 'site']) {
        fs.mkdirSync(path.join(dir, folder));
        fs.writeFileSync(path.join(dir, folder, 'demo.bundle.js'), `console.log("${folder}", process.env.PLACE);`);
        fs.writeFileSync(path.join(dir, folder, '.env'), `PLACE=${folder}-env\n`);
      }
      fs.writeFileSync(path.join(dir, 'app', 'demo'), generateRunnerScript({ name: 'demo' }), { mode: 0o755 });
      fs.symlinkSync('../app/demo', path.join(dir, 'site', 'demo'));

      const run = execFileSync(path.join(dir, 'site', 'demo'), [], { env: { ...process.env, HOME: dir } });

      expect(run.toString()).toBe('site site-env\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('values from the config', () => {
    it('writes the app name into the runner as a plain word', () => {
      for (const [cliMode, seaMode] of [[false, false], [true, false], [false, true], [true, true]]) {
        const script = generateRunnerScript({ name: 'demo app "v2"', version: '1.0.0' }, cliMode, seaMode);
        expect(script).toContain('demo_app__v2_');
        expect(script).not.toContain('demo app');
      }
    });

    it('keeps a valid app name unchanged', () => {
      expect(generateRunnerScript({ name: 'my-app_1.2' })).toContain('BUNDLE="${SCRIPT_DIR}/my-app_1.2.bundle.js"');
    });

    it('prints the Node.js range from the config as written', () => {
      const script = generateRunnerScript({ name: 'app', nodeVersion: '>=22.0.0 || ^24' });
      expect(script).toContain('echo "Install Node.js >=22.0.0 || ^24: https://nodejs.org"');
      expect(script).toContain('echo "Error: Node.js >=22.0.0 || ^24 required, found v$(node -v)"');
    });

    it('prints only range characters of the Node.js range', () => {
      expect(sanitizeVersionRange('>=22 <25 || ^26.1.0-rc.1')).toBe('>=22 <25 || ^26.1.0-rc.1');
      const script = generateRunnerScript({ name: 'app', nodeVersion: '>=22 $NODE_HINT' });
      expect(script).toContain('echo "Install Node.js >=22 _NODE_HINT: https://nodejs.org"');
    });

  });
});
