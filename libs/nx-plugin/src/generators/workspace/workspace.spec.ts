import { readJson, type Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

import { getFrontmcpVersion } from '../../utils/versions';
import { workspaceGenerator } from './workspace';

// Mock the app generator to avoid dependency issues in unit tests
jest.mock('../app/app', () => ({
  appGenerator: jest.fn().mockResolvedValue(undefined),
}));

describe('workspace generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('should generate workspace root files', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    expect(tree.exists('my-project/nx.json')).toBe(true);
    expect(tree.exists('my-project/tsconfig.base.json')).toBe(true);
    expect(tree.exists('my-project/package.json')).toBe(true);
    expect(tree.exists('my-project/.gitignore')).toBe(true);
    expect(tree.exists('my-project/.prettierrc')).toBe(true);
  });

  it('should pin swc to the versions the nx peer range accepts', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    const pkg = readJson(tree, 'my-project/package.json');
    expect(pkg.devDependencies['@swc/core']).toBe('~1.16.30');
    expect(pkg.devDependencies['@swc-node/register']).toBe('~1.12.1');
  });

  it('takes TypeScript 6 with a tsconfig.base.json it accepts: no baseUrl (TS5101), bundler resolution (TS5107)', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    expect(readJson(tree, 'my-project/package.json').devDependencies['typescript']).toBe('~6.0.3');
    const { compilerOptions } = readJson(tree, 'my-project/tsconfig.base.json');
    expect(compilerOptions.baseUrl).toBeUndefined();
    expect(compilerOptions.moduleResolution).toBe('bundler');
  });

  it('ranges the FrontMCP packages at ^ the plugin version, as the upgrade guide does (BC2-192)', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    const { dependencies, devDependencies } = readJson(tree, 'my-project/package.json');
    for (const range of [dependencies['@frontmcp/sdk'], devDependencies['frontmcp'], devDependencies['@frontmcp/nx']]) {
      expect(range).toBe(`^${getFrontmcpVersion()}`);
    }
  });

  it('should create apps, libs, servers directories', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    expect(tree.exists('my-project/apps/.gitkeep')).toBe(true);
    expect(tree.exists('my-project/libs/.gitkeep')).toBe(true);
    expect(tree.exists('my-project/servers/.gitkeep')).toBe(true);
  });

  it('should set package manager in nx.json', async () => {
    await workspaceGenerator(tree, { name: 'my-project', packageManager: 'yarn', skipInstall: true });

    const nxJson = readJson(tree, 'my-project/nx.json');
    expect(nxJson.cli.packageManager).toBe('yarn');
  });

  it('should set workspace name in package.json', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    const packageJson = readJson(tree, 'my-project/package.json');
    expect(packageJson.name).toBe('my-project');
    expect(packageJson.workspaces).toContain('apps/*');
    expect(packageJson.workspaces).toContain('libs/*');
    expect(packageJson.workspaces).toContain('servers/*');
  });

  it('should include frontmcp dependencies', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    const packageJson = readJson(tree, 'my-project/package.json');
    expect(packageJson.dependencies['@frontmcp/sdk']).toBeDefined();
    expect(packageJson.dependencies['frontmcp']).toBeUndefined();
    expect(packageJson.devDependencies['frontmcp']).toBeDefined();
    expect(packageJson.devDependencies['@frontmcp/nx']).toBeDefined();
    expect(packageJson.devDependencies['@frontmcp/testing']).toBeDefined();
  });

  it('should compose with app generator when createSampleApp is true', async () => {
    const { appGenerator } = require('../app/app');
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true, createSampleApp: true });

    expect(appGenerator).toHaveBeenCalledWith(
      tree,
      expect.objectContaining({
        name: 'demo',
        directory: 'my-project/apps/demo',
      }),
    );
  });

  it('passes discover to the sample app (#1845)', async () => {
    const { appGenerator } = require('../app/app');
    (appGenerator as jest.Mock).mockClear();
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true, discover: true });

    expect(appGenerator).toHaveBeenCalledWith(tree, expect.objectContaining({ name: 'demo', discover: true }));
  });

  it('scaffolds the sample app with a tools list by default', async () => {
    const { appGenerator } = require('../app/app');
    (appGenerator as jest.Mock).mockClear();
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    expect(appGenerator).toHaveBeenCalledWith(tree, expect.objectContaining({ discover: false }));
  });

  it('should not compose with app generator when createSampleApp is false', async () => {
    const { appGenerator } = require('../app/app');
    (appGenerator as jest.Mock).mockClear();
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true, createSampleApp: false });

    expect(appGenerator).not.toHaveBeenCalled();
  });

  it('should default packageManager to npm', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    const nxJson = readJson(tree, 'my-project/nx.json');
    expect(nxJson.cli.packageManager).toBe('npm');
  });

  it('should make the FrontMCP build and test executors cacheable', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    const { targetDefaults, namedInputs } = readJson(tree, 'my-project/nx.json');
    expect(targetDefaults['@frontmcp/nx:build']).toMatchObject({ cache: true, inputs: ['production', '^production'] });
    expect(targetDefaults['@frontmcp/nx:build-exec']).toMatchObject({ cache: true });
    expect(targetDefaults['@frontmcp/nx:test']).toMatchObject({ cache: true });
    expect(namedInputs.production).toContain('!{projectRoot}/jest.config.cjs');
  });

  it('does not register @nx/js/typescript, whose sync generator needs a solution-style root tsconfig.json', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    const { plugins } = readJson<{ plugins: Array<string | { plugin: string }> }>(tree, 'my-project/nx.json');
    const names = plugins.map((entry) => (typeof entry === 'string' ? entry : entry.plugin));
    expect(names).not.toContain('@nx/js/typescript');
    expect(tree.exists('my-project/tsconfig.json')).toBe(false);
  });

  it('ignores the Vercel Build Output API tree', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    expect(tree.read('my-project/.gitignore', 'utf-8')).toContain('.vercel/');
  });

  it('should return install task when skipInstall is false', async () => {
    const callback = await workspaceGenerator(tree, { name: 'my-project', skipInstall: false });
    expect(typeof callback).toBe('function');
  });

  it('should generate AI agent configuration files', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    expect(tree.exists('my-project/CLAUDE.md')).toBe(true);
    expect(tree.exists('my-project/AGENTS.md')).toBe(true);
    expect(tree.exists('my-project/.mcp.json')).toBe(true);
    expect(tree.exists('my-project/.cursorrules')).toBe(true);
  });

  it('should configure frontmcp-docs MCP server in .mcp.json', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    const mcpJson = readJson(tree, 'my-project/.mcp.json');
    expect(mcpJson.mcpServers['frontmcp-docs']).toBeDefined();
    expect(mcpJson.mcpServers['frontmcp-docs']).toEqual({ type: 'http', url: 'https://mcp.frontmcp.dev' });
  });

  it('should include workspace name in CLAUDE.md', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    const claudeMd = tree.read('my-project/CLAUDE.md', 'utf-8');
    expect(claudeMd).toContain('my-project');
  });

  it('should include package manager in AGENTS.md', async () => {
    await workspaceGenerator(tree, { name: 'my-project', packageManager: 'yarn', skipInstall: true });

    const agentsMd = tree.read('my-project/AGENTS.md', 'utf-8');
    expect(agentsMd).toContain('yarn');
  });

  it('should generate README.md', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    expect(tree.exists('my-project/README.md')).toBe(true);
  });

  it('should generate .nvmrc with Node.js 24', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    expect(tree.exists('my-project/.nvmrc')).toBe(true);
    const nvmrc = tree.read('my-project/.nvmrc', 'utf-8');
    expect(nvmrc?.trim()).toBe('24');
  });

  it('should include workspace name in README.md', async () => {
    await workspaceGenerator(tree, { name: 'my-project', skipInstall: true });

    const readme = tree.read('my-project/README.md', 'utf-8');
    expect(readme).toContain('my-project');
  });

  it('should include package manager install command in README.md', async () => {
    await workspaceGenerator(tree, { name: 'my-project', packageManager: 'yarn', skipInstall: true });

    const readme = tree.read('my-project/README.md', 'utf-8');
    expect(readme).toContain('yarn install');
  });

  it('should export default', async () => {
    const mod = await import('./workspace');
    expect(mod.default).toBe(workspaceGenerator);
  });

  describe('git initialization', () => {
    let execSyncMock: jest.SpyInstance;

    beforeEach(() => {
      const cp = require('child_process');
      execSyncMock = jest.spyOn(cp, 'execSync').mockImplementation(() => Buffer.from(''));
    });

    afterEach(() => {
      execSyncMock.mockRestore();
    });

    it('should initialize git repository by default', async () => {
      const callback = await workspaceGenerator(tree, { name: 'git-project', skipInstall: true });
      callback();

      expect(execSyncMock).toHaveBeenCalledWith('git init', expect.objectContaining({ stdio: 'ignore' }));
      expect(execSyncMock).toHaveBeenCalledWith('git add -A', expect.objectContaining({ stdio: 'ignore' }));
      expect(execSyncMock).toHaveBeenCalledWith(
        'git commit -m "Initial commit"',
        expect.objectContaining({ stdio: 'ignore' }),
      );
    });

    it('should skip git init when skipGit is true', async () => {
      const callback = await workspaceGenerator(tree, { name: 'no-git-project', skipInstall: true, skipGit: true });
      callback();

      expect(execSyncMock).not.toHaveBeenCalledWith('git init', expect.anything());
    });

    it('should install packages and then initialize git when skipInstall is false', async () => {
      const devkit = require('@nx/devkit');
      const installSpy = jest.spyOn(devkit, 'installPackagesTask').mockImplementation(() => undefined);
      try {
        const callback = await workspaceGenerator(tree, { name: 'installed-project', skipInstall: false });
        callback();

        expect(installSpy).toHaveBeenCalledWith(tree);
        expect(execSyncMock).toHaveBeenCalledWith('git init', expect.objectContaining({ stdio: 'ignore' }));
      } finally {
        installSpy.mockRestore();
      }
    });

    it('should not initialize git after installing when skipGit is true', async () => {
      const devkit = require('@nx/devkit');
      const installSpy = jest.spyOn(devkit, 'installPackagesTask').mockImplementation(() => undefined);
      try {
        const callback = await workspaceGenerator(tree, {
          name: 'installed-no-git',
          skipInstall: false,
          skipGit: true,
        });
        callback();

        expect(installSpy).toHaveBeenCalled();
        expect(execSyncMock).not.toHaveBeenCalledWith('git init', expect.anything());
      } finally {
        installSpy.mockRestore();
      }
    });

    it('should silently skip git init when git is not available', async () => {
      execSyncMock.mockImplementation(() => {
        throw new Error('git: command not found');
      });

      const callback = await workspaceGenerator(tree, { name: 'no-git-binary', skipInstall: true });
      // Should not throw
      expect(() => callback()).not.toThrow();
    });
  });
});
