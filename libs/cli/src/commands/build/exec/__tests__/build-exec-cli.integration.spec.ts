/**
 * Integration test for the buildExec() pipeline.
 * Tests both server-only and CLI modes using real file I/O in a temp directory,
 * with mocked compilation and bundling steps.
 */

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

// ---- Mocks (jest.mock is hoisted, so factories must not reference module-level const) ----

jest.mock('@frontmcp/utils', () => ({
  ensureDir: jest.fn().mockResolvedValue(undefined),
  fileExists: jest.fn().mockResolvedValue(false),
  rm: jest.fn().mockResolvedValue(undefined),
  runCmd: jest.fn().mockResolvedValue(undefined),
  writeJSON: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../../core/colors', () => ({
  c: (_color: string, text: string) => text,
}));

jest.mock('../../../../core/tsconfig', () => ({
  REQUIRED_DECORATOR_FIELDS: { target: 'ES2022' },
}));

jest.mock('../esbuild-bundler', () => ({
  bundleWithEsbuild: jest.fn(),
  formatSize: (bytes: number) => `${bytes} B`,
}));

jest.mock('../output-package', () => ({
  claimOutputPackage: jest.fn(),
  isEsModuleFolder: jest.fn(),
  markCompiledFilesCommonJs: jest.fn(),
  outputDependencies: jest.fn(),
  outputPackageFile: jest.requireActual('../output-package').outputPackageFile,
  writeOutputPackage: jest.fn(),
}));

jest.mock('../config', () => {
  const actual = jest.requireActual('../config');
  return {
    ...actual,
    loadExecConfig: jest.fn(),
  };
});

jest.mock('../../../../shared/fs', () => ({
  resolveEntry: jest.fn().mockResolvedValue('/fake/src/main.ts'),
}));

jest.mock('../setup', () => {
  const actual = jest.requireActual('../setup');
  return {
    ...actual,
    validateStepGraph: jest.fn().mockReturnValue([]),
  };
});

// CLI runtime mocks — mock actual modules (dynamic import('./x.js') resolves to ./x.ts in jest)
jest.mock('../cli-runtime/schema-extractor', () => ({
  extractSchemas: jest.fn(),
  SYSTEM_TOOL_NAMES: new Set([
    'list-jobs', 'execute-job', 'get-job-status', 'register-job', 'remove-job',
    'list-workflows', 'execute-workflow', 'get-workflow-status', 'register-workflow', 'remove-workflow',
  ]),
}));

jest.mock('../cli-runtime/generate-cli-entry', () => ({
  generateCliEntry: jest.fn(),
  resolveToolCommandName: jest.fn().mockImplementation((name: string) => {
    const cmdName = name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').replace(/([A-Z])([A-Z][a-z])/g, '$1-$2').toLowerCase().replace(/_/g, '-');
    return { cmdName, wasRenamed: false };
  }),
}));

jest.mock('../cli-runtime/output-formatter', () => ({
  generateOutputFormatterSource: jest.fn(),
}));

jest.mock('../cli-runtime/session-manager', () => ({
  generateSessionManagerSource: jest.fn(),
}));

jest.mock('../cli-runtime/credential-store', () => ({
  generateCredentialStoreSource: jest.fn(),
}));

jest.mock('../cli-runtime/oauth-helper', () => ({
  generateOAuthHelperSource: jest.fn(),
}));

jest.mock('../cli-runtime/cli-bundler', () => ({
  bundleCliWithEsbuild: jest.fn(),
}));

jest.mock('../cli-runtime/daemon-client', () => ({
  generateDaemonClientSource: jest.fn().mockReturnValue('// daemon client\nmodule.exports = {};'),
}));

jest.mock('../sea-builder', () => ({
  buildSea: jest.fn(),
}));

jest.mock('../../copy-widgets', () => ({
  shipWidgetSources: jest.fn().mockResolvedValue({ copied: [], conflicts: [] }),
}));

// ---- Imports (after mocks are set up) ----

import { buildExec } from '../index';
import { loadExecConfig } from '../config';
import { bundleWithEsbuild } from '../esbuild-bundler';
import { runCmd, fileExists, rm } from '@frontmcp/utils';
import { validateStepGraph } from '../setup';

// Get typed mock references
const mockLoadExecConfig = loadExecConfig as jest.MockedFunction<typeof loadExecConfig>;
const mockBundleWithEsbuild = bundleWithEsbuild as jest.MockedFunction<typeof bundleWithEsbuild>;
const mockRunCmd = runCmd as jest.MockedFunction<typeof runCmd>;
const mockFileExists = fileExists as jest.MockedFunction<typeof fileExists>;
const mockValidateStepGraph = validateStepGraph as jest.MockedFunction<typeof validateStepGraph>;

// CLI runtime mock references
function getCliMocks() {
  const schemaExtractor = require('../cli-runtime/schema-extractor');
  const cliEntry = require('../cli-runtime/generate-cli-entry');
  const outputFormatter = require('../cli-runtime/output-formatter');
  const sessionManager = require('../cli-runtime/session-manager');
  const credentialStore = require('../cli-runtime/credential-store');
  const oauthHelper = require('../cli-runtime/oauth-helper');
  const cliBundler = require('../cli-runtime/cli-bundler');

  return {
    extractSchemas: schemaExtractor.extractSchemas as jest.Mock,
    generateCliEntry: cliEntry.generateCliEntry as jest.Mock,
    resolveToolCommandName: cliEntry.resolveToolCommandName as jest.Mock,
    generateOutputFormatterSource: outputFormatter.generateOutputFormatterSource as jest.Mock,
    generateSessionManagerSource: sessionManager.generateSessionManagerSource as jest.Mock,
    generateCredentialStoreSource: credentialStore.generateCredentialStoreSource as jest.Mock,
    generateOAuthHelperSource: oauthHelper.generateOAuthHelperSource as jest.Mock,
    bundleCliWithEsbuild: cliBundler.bundleCliWithEsbuild as jest.Mock,
  };
}

let tmpDir: string;
let outDir: string;

beforeEach(() => {
  jest.clearAllMocks();

  // Create real temp directory
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildexec-test-'));
  outDir = path.join(tmpDir, 'dist');
  fs.mkdirSync(outDir, { recursive: true });

  // Default config
  mockLoadExecConfig.mockResolvedValue({
    name: 'test-app',
    version: '2.0.0',
    nodeVersion: '>=22.0.0',
  });

  mockFileExists.mockResolvedValue(false);
  mockRunCmd.mockResolvedValue(undefined);

  // Mock esbuild bundler: write a fake bundle file
  mockBundleWithEsbuild.mockImplementation(async (_entry: string, outDirPath: string, config: { name: string }, options?: { outputName?: string }) => {
    const name = options?.outputName || config.name;
    const bundlePath = path.join(outDirPath, `${name}.bundle.js`);
    fs.writeFileSync(bundlePath, '// fake server bundle\nmodule.exports = {};');
    return { bundlePath, bundleSize: 1024, externalImports: ['@frontmcp/sdk'] };
  });

  // Setup SEA builder mock
  const seaBuilder = require('../sea-builder');
  (seaBuilder.buildSea as jest.Mock).mockImplementation(async (_bundlePath: string, seaOutDir: string, appName: string) => {
    const executablePath = path.join(seaOutDir, `${appName}-bin`);
    fs.writeFileSync(executablePath, '// fake SEA binary');
    return { executablePath, executableSize: 50000 };
  });

  // Setup CLI runtime module mocks
  const cli = getCliMocks();

  cli.extractSchemas.mockResolvedValue({
    tools: [
      {
        name: 'search_users',
        description: 'Search for users',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
      {
        name: 'add_numbers',
        description: 'Add two numbers',
        inputSchema: {
          type: 'object',
          properties: { a: { type: 'number' }, b: { type: 'number' } },
        },
      },
    ],
    resources: [
      { uri: 'file://config.json', name: 'Config', description: 'App config' },
    ],
    resourceTemplates: [],
    prompts: [
      {
        name: 'code_review',
        description: 'Review code',
        arguments: [{ name: 'code', required: true }],
      },
    ],
    capabilities: { skills: false, jobs: false, workflows: false },
    skillAssets: [],
  });

  cli.generateCliEntry.mockReturnValue('// generated CLI entry\nvar { Command } = require("commander");');
  cli.generateOutputFormatterSource.mockReturnValue('// output formatter\nmodule.exports = {};');
  cli.generateSessionManagerSource.mockReturnValue('// session manager\nmodule.exports = {};');
  cli.generateCredentialStoreSource.mockReturnValue('// credential store\nmodule.exports = {};');
  cli.generateOAuthHelperSource.mockReturnValue('// oauth helper\nmodule.exports = {};');

  cli.bundleCliWithEsbuild.mockImplementation(async (_entry: string, outDirPath: string, config: { name: string }) => {
    const bundlePath = path.join(outDirPath, `${config.name}-cli.bundle.js`);
    fs.writeFileSync(bundlePath, '#!/usr/bin/env node\n// fake CLI bundle');
    return { bundlePath, bundleSize: 2048, externalImports: ['sharp'] };
  });
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('buildExec() integration', () => {
  describe('server-only mode (cli = false)', () => {
    it('should produce server bundle, manifest, runner, and installer', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false } as any);

        expect(fs.existsSync(path.join(outDir, 'test-app.bundle.js'))).toBe(true);

        const manifestPath = path.join(outDir, 'test-app.manifest.json');
        expect(fs.existsSync(manifestPath)).toBe(true);
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        expect(manifest.name).toBe('test-app');
        expect(manifest.version).toBe('2.0.0');
        expect(manifest.bundle).toBe('test-app.bundle.js');

        const runnerPath = path.join(outDir, 'test-app');
        expect(fs.existsSync(runnerPath)).toBe(true);
        expect(fs.readFileSync(runnerPath, 'utf-8')).toContain('#!/usr/bin/env bash');

        const installerPath = path.join(outDir, 'install-test-app.sh');
        expect(fs.existsSync(installerPath)).toBe(true);
        expect(fs.readFileSync(installerPath, 'utf-8')).toContain('#!/usr/bin/env bash');
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should NOT include cli in manifest in server-only mode', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false } as any);

        const manifest = JSON.parse(
          fs.readFileSync(path.join(outDir, 'test-app.manifest.json'), 'utf-8'),
        );
        expect(manifest.cli).toBeUndefined();
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should use server bundle in runner script when CLI disabled', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false } as any);

        const runnerContent = fs.readFileSync(path.join(outDir, 'test-app'), 'utf-8');
        expect(runnerContent).toContain('test-app.bundle.js');
        expect(runnerContent).not.toContain('test-app-cli.bundle.js');
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('CLI mode (cli = true)', () => {
    it('should produce all server artifacts plus CLI bundle', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: true } as any);

        expect(fs.existsSync(path.join(outDir, 'test-app.bundle.js'))).toBe(true);
        expect(fs.existsSync(path.join(outDir, 'test-app.manifest.json'))).toBe(true);
        expect(fs.existsSync(path.join(outDir, 'test-app'))).toBe(true);
        expect(fs.existsSync(path.join(outDir, 'install-test-app.sh'))).toBe(true);
        expect(fs.existsSync(path.join(outDir, 'test-app-cli.bundle.js'))).toBe(true);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should include CLI metadata in manifest', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: true } as any);

        const manifest = JSON.parse(
          fs.readFileSync(path.join(outDir, 'test-app.manifest.json'), 'utf-8'),
        );
        expect(manifest.cli).toBeDefined();
        expect(manifest.cli.enabled).toBe(true);
        expect(manifest.cli.cliBundle).toBe('test-app-cli.bundle.js');
        expect(manifest.cli.toolCount).toBe(2);
        expect(manifest.cli.resourceCount).toBe(1);
        expect(manifest.cli.templateCount).toBe(0);
        expect(manifest.cli.promptCount).toBe(1);
        expect(manifest.cli.oauthEnabled).toBe(false);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should dispatch runner to CLI bundle in CLI mode', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: true } as any);

        const runnerContent = fs.readFileSync(path.join(outDir, 'test-app'), 'utf-8');
        expect(runnerContent).toContain('test-app-cli.bundle.js');
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should clean up __cli_temp directory', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: true } as any);

        expect(fs.existsSync(path.join(outDir, '__cli_temp'))).toBe(false);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should extract schemas from server bundle', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: true } as any);

        const cli = getCliMocks();
        // F4: schema extraction is now run once per build — the result is
        // reused for both the manifest port resolution (#371) and CLI
        // command generation, instead of two ~200ms calls per build.
        expect(cli.extractSchemas).toHaveBeenCalledTimes(1);
        expect(cli.extractSchemas.mock.calls[0][0]).toContain('test-app.bundle.js');
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should pass correct options to generateCliEntry', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: true } as any);

        const cli = getCliMocks();
        expect(cli.generateCliEntry).toHaveBeenCalledTimes(1);
        const entryOpts = cli.generateCliEntry.mock.calls[0][0];
        expect(entryOpts.appName).toBe('test-app');
        expect(entryOpts.appVersion).toBe('2.0.0');
        expect(entryOpts.serverBundleFilename).toBe('test-app.bundle.js');
        expect(entryOpts.schema.tools).toHaveLength(2);
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('config flag vs opts flag', () => {
    it('should enable CLI mode from config.cli.enabled', async () => {
      mockLoadExecConfig.mockResolvedValue({
        name: 'test-app',
        version: '2.0.0',
        cli: { enabled: true },
      });

      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir } as any);

        const cli = getCliMocks();
        // Single shared extraction (F4).
        expect(cli.extractSchemas).toHaveBeenCalledTimes(1);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should enable CLI mode from opts.cli flag', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: true } as any);

        const cli = getCliMocks();
        // Single shared extraction (F4).
        expect(cli.extractSchemas).toHaveBeenCalledTimes(1);
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('manifest structure', () => {
    it('should include correct base manifest fields', async () => {
      mockLoadExecConfig.mockResolvedValue({
        name: 'test-app',
        version: '2.0.0',
        nodeVersion: '>=22.0.0',
        storage: { type: 'sqlite', required: true },
        network: { defaultPort: 8080, supportsSocket: false },
      });

      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false } as any);

        const manifest = JSON.parse(
          fs.readFileSync(path.join(outDir, 'test-app.manifest.json'), 'utf-8'),
        );
        expect(manifest.nodeVersion).toBe('>=22.0.0');
        expect(manifest.storage).toEqual({ type: 'sqlite', required: true });
        expect(manifest.network).toEqual({ defaultPort: 8080, supportsSocket: false });
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('build block of the deployments[] config shape', () => {
    it('reaches the server bundle and the manifest', async () => {
      mockLoadExecConfig.mockResolvedValue({
        name: 'test-app',
        version: '2.0.0',
        build: {
          esbuild: { external: ['left-external'], define: { 'process.env.FLAVOR': '"v1"' } },
          dependencies: { nativeAddons: ['better-sqlite3'], system: ['ffmpeg'] },
          storage: { type: 'sqlite', required: true },
          network: { defaultPort: 8080 },
        },
      });

      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false } as any);

        const bundledConfig = mockBundleWithEsbuild.mock.calls[0][2];
        expect(bundledConfig.esbuild).toEqual({ external: ['left-external'], define: { 'process.env.FLAVOR': '"v1"' } });
        expect(bundledConfig.dependencies?.nativeAddons).toEqual(['better-sqlite3']);
        const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'test-app.manifest.json'), 'utf-8'));
        expect(manifest.dependencies).toEqual({ system: ['ffmpeg'], nativeAddons: ['better-sqlite3'] });
        expect(manifest.storage).toEqual({ type: 'sqlite', required: true });
        expect(manifest.network.defaultPort).toBe(8080);
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('native addons with a single executable (SEA) build', () => {
    it.each([
      ['--target cli', { cli: true, sea: true }],
      ['--target node with sea.enabled', { cli: false, sea: true }],
    ])('%s refuses before compiling anything', async (_label, flags) => {
      mockLoadExecConfig.mockResolvedValue({
        name: 'test-app',
        version: '2.0.0',
        build: { dependencies: { nativeAddons: ['better-sqlite3'] } },
      });

      const originalCwd = process.cwd();
      process.chdir(tmpDir);
      try {
        await expect(buildExec({ outDir, ...flags } as any)).rejects.toThrow(
          'An SEA binary can only load Node built-ins, so it cannot load the native addon(s) better-sqlite3 (build.dependencies.nativeAddons).',
        );
        expect(mockBundleWithEsbuild).not.toHaveBeenCalled();
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('compilation step', () => {
    it('should call runCmd for TypeScript compilation', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false } as any);

        expect(mockRunCmd).toHaveBeenCalledTimes(1);
        expect(mockRunCmd.mock.calls[0][0]).toBe('npx');
        const args = mockRunCmd.mock.calls[0][1];
        expect(args).toContain('tsc');
        expect(args).toContain('--module');
        expect(args).toContain('commonjs');
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should use --project flag when tsconfig.json exists', async () => {
      mockFileExists.mockResolvedValue(true);
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false } as any);

        const args = mockRunCmd.mock.calls[0][1];
        expect(args).toContain('--project');
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should use entry from opts and pass to resolveEntry', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false, entry: 'src/custom.ts' } as any);

        const { resolveEntry } = require('../../../../shared/fs');
        expect(resolveEntry).toHaveBeenCalledWith(expect.any(String), 'src/custom.ts');
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('setup validation', () => {
    it('should log warnings but continue when validateStepGraph returns warnings', async () => {
      mockValidateStepGraph.mockReturnValue(['Warning: step "b" may be unreachable']);
      mockLoadExecConfig.mockResolvedValue({
        name: 'test-app',
        version: '2.0.0',
        setup: { steps: [{ id: 'a', prompt: 'A' }] },
      });

      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        // Should not throw
        await buildExec({ outDir, cli: false } as any);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should throw on real validation errors from validateStepGraph', async () => {
      mockValidateStepGraph.mockReturnValue(['Step "a": next target "b" does not exist']);
      mockLoadExecConfig.mockResolvedValue({
        name: 'test-app',
        version: '2.0.0',
        setup: { steps: [{ id: 'a', prompt: 'A' }] },
      });

      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await expect(buildExec({ outDir, cli: false } as any))
          .rejects.toThrow('Setup questionnaire has validation errors');
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('SEA mode', () => {
    it('should call buildSea for server bundle in SEA mode', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false, sea: true } as any);

        const seaBuilder = require('../sea-builder');
        expect(seaBuilder.buildSea).toHaveBeenCalledTimes(1);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should rebuild selfContained bundle before SEA', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false, sea: true } as any);

        // First call: non-self-contained, second: self-contained for SEA
        expect(mockBundleWithEsbuild).toHaveBeenCalledTimes(2);
        const secondCall = mockBundleWithEsbuild.mock.calls[1];
        expect(secondCall[3]).toEqual(expect.objectContaining({ selfContained: true }));
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should call buildSea once (CLI only) when both sea and cli enabled', async () => {
      // #373 — `--target cli` previously emitted both a server SEA (~114 MB,
      // unused by the runner) and a CLI SEA. Now only the CLI SEA is built;
      // the server-mode pass is reserved for `--target node`.
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: true, sea: true } as any);

        const seaBuilder = require('../sea-builder');
        expect(seaBuilder.buildSea).toHaveBeenCalledTimes(1);
        // Confirm it's the CLI binary that was built (name has `-cli` suffix)
        const seaCalls = seaBuilder.buildSea.mock.calls as Array<[unknown, unknown, string]>;
        expect(seaCalls[0]?.[2]).toMatch(/-cli$/);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('builds the server SEA only (not CLI) for --target node', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);
      try {
        await buildExec({ outDir, sea: true } as any);
        const seaBuilder = require('../sea-builder');
        expect(seaBuilder.buildSea).toHaveBeenCalledTimes(1);
        const seaCalls = seaBuilder.buildSea.mock.calls as Array<[unknown, unknown, string]>;
        expect(seaCalls[0]?.[2]).not.toMatch(/-cli$/);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should generate SEA runner script', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false, sea: true } as any);

        const runnerContent = fs.readFileSync(path.join(outDir, 'test-app'), 'utf-8');
        expect(runnerContent).toContain('single executable');
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('intermediate folders of a nested entry', () => {
    it('removes the folders tsc created and keeps the ones the output location already had', async () => {
      fs.mkdirSync(path.join(outDir, 'assets'));
      fs.writeFileSync(path.join(outDir, 'assets', 'logo.svg'), '<svg/>');
      mockRunCmd.mockImplementation(async () => {
        fs.mkdirSync(path.join(outDir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(outDir, 'src', 'main.js'), 'module.exports = {};');
      });
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false } as any);

        expect(fs.existsSync(path.join(outDir, 'src'))).toBe(false);
        expect(fs.readFileSync(path.join(outDir, 'assets', 'logo.svg'), 'utf-8')).toBe('<svg/>');
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('FileSource widgets (#649)', () => {
    it('ships widget sources flat into outDir, next to the bundle, after the intermediate cleanup', async () => {
      const { shipWidgetSources } = require('../../copy-widgets');
      (shipWidgetSources as jest.Mock).mockImplementation(async (opts: { outDir: string }) => {
        fs.writeFileSync(path.join(opts.outDir, 'queue.widget.tsx'), 'export default () => null;');
        return { copied: ['queue.widget.tsx'], conflicts: [] };
      });
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false } as any);

        expect(shipWidgetSources).toHaveBeenCalledWith(
          expect.objectContaining({ srcRoot: '/fake/src', outDir, layout: 'flat', label: '[build:exec]' }),
        );
        // Copied after the cleanup step, which deletes top-level intermediate files.
        expect(fs.existsSync(path.join(outDir, 'queue.widget.tsx'))).toBe(true);
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('package.json of the output', () => {
    const outputPackage = jest.requireMock('../output-package') as Record<string, jest.Mock>;

    async function build(opts: Record<string, unknown>): Promise<void> {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);
      try {
        await buildExec({ outDir, ...opts } as any);
      } finally {
        process.chdir(originalCwd);
      }
    }

    it('lists what both bundles import', async () => {
      const dependencies = { dependencies: { '@frontmcp/sdk': '1.15.0' } };
      outputPackage.claimOutputPackage.mockResolvedValueOnce(true);
      outputPackage.outputDependencies.mockResolvedValueOnce(dependencies);

      await build({ cli: true });

      expect(outputPackage.outputDependencies).toHaveBeenCalledWith(expect.any(String), ['@frontmcp/sdk', 'sharp']);
      expect(outputPackage.writeOutputPackage).toHaveBeenCalledWith(
        path.join(outDir, 'package.json'),
        expect.any(String),
        dependencies,
      );
    });

    it('is left alone when no build wrote it, and the list goes into a file of its own', async () => {
      const dependencies = { dependencies: { '@frontmcp/sdk': '2.0.0' } };
      outputPackage.claimOutputPackage.mockResolvedValueOnce(false);
      outputPackage.outputDependencies.mockResolvedValueOnce(dependencies);

      await build({ cli: false });

      expect(outputPackage.markCompiledFilesCommonJs).not.toHaveBeenCalled();
      expect(outputPackage.writeOutputPackage.mock.calls).toEqual([
        [path.join(outDir, 'test-app.package.json'), expect.any(String), dependencies],
      ]);
      expect(fs.readFileSync(path.join(outDir, 'install-test-app.sh'), 'utf-8')).toContain('test-app.package.json');
    });

    it.each([
      ['is removed when the compile fails, so that the next build claims the output', true],
      ['is left alone when the compile fails and no build wrote it', false],
    ])('%s', async (_label, isClaimed) => {
      const removed = jest.mocked(rm).mockImplementation(async (file, options) => fs.rmSync(file, options));
      const file = path.join(outDir, 'package.json');
      outputPackage.claimOutputPackage.mockResolvedValueOnce(isClaimed);
      mockRunCmd.mockImplementation(async () => {
        fs.writeFileSync(file, '{"type":"module"}');
        throw new Error('tsc failed');
      });

      await expect(build({ cli: false })).rejects.toThrow('tsc failed');

      expect(fs.existsSync(file)).toBe(!isClaimed);
      removed.mockReset();
    });

    it('is left alone, with a warning, when it makes the output an ES module', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      outputPackage.claimOutputPackage.mockResolvedValueOnce(false);
      outputPackage.isEsModuleFolder.mockResolvedValueOnce(true);

      await build({ cli: false });

      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/sets "type": "module".*--out-dir/));
      expect(outputPackage.writeOutputPackage.mock.calls[0][0]).toBe(path.join(outDir, 'test-app.package.json'));
      warn.mockRestore();
    });
  });

  describe('installer script', () => {
    it('should generate installer script', async () => {
      const originalCwd = process.cwd();
      process.chdir(tmpDir);

      try {
        await buildExec({ outDir, cli: false } as any);

        const installerPath = path.join(outDir, 'install-test-app.sh');
        expect(fs.existsSync(installerPath)).toBe(true);
        const content = fs.readFileSync(installerPath, 'utf-8');
        expect(content).toContain('#!/usr/bin/env bash');
      } finally {
        process.chdir(originalCwd);
      }
    });
  });
});
