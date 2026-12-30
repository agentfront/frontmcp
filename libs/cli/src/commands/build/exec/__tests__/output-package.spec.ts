import * as path from 'path';
import { tmpdir } from 'os';

import { fileExists, mkdir, mkdtemp, readJSON, rm, writeFile, writeJSON } from '@frontmcp/utils';

import {
  assertClientInstalled,
  claimOutputPackage,
  markCompiledFilesCommonJs,
  outputDependencies,
  writeOutputPackage,
} from '../output-package';

describe('the package.json of a build output', () => {
  let project: string;
  let outDir: string;

  beforeEach(async () => {
    project = await mkdtemp(path.join(tmpdir(), 'output-package-'));
    outDir = path.join(project, 'dist', 'cli');
    await mkdir(outDir, { recursive: true });
  });

  afterEach(() => rm(project, { recursive: true, force: true }));

  const writePackage = (directory: string, content: Record<string, unknown>) =>
    writeJSON(path.join(directory, 'package.json'), content);
  const outputPackage = () => readJSON<Record<string, unknown>>(path.join(outDir, 'package.json'));

  async function installPackage(name: string, version: string): Promise<void> {
    const directory = path.join(project, 'node_modules', name);
    await mkdir(directory, { recursive: true });
    await writePackage(directory, { name, version, exports: { '.': './index.js' } });
  }

  describe('claimOutputPackage', () => {
    it('claims an output folder without one, and one an earlier build wrote', async () => {
      expect(await claimOutputPackage(outDir)).toBe(true);
      await writeOutputPackage(outDir, {});
      expect(await claimOutputPackage(outDir)).toBe(true);
      expect(await outputPackage()).toBeNull();
    });

    it('leaves a package.json no build wrote', async () => {
      await writePackage(outDir, { name: 'mine' });
      expect(await claimOutputPackage(outDir)).toBe(false);
      expect(await outputPackage()).toEqual({ name: 'mine' });
    });

    it('leaves one it cannot read', async () => {
      await writeFile(path.join(outDir, 'package.json'), '{ broken');
      expect(await claimOutputPackage(outDir)).toBe(false);
      expect(await fileExists(path.join(outDir, 'package.json'))).toBe(true);
    });

    it('stops when that one makes the output an ES module', async () => {
      await writePackage(outDir, { name: 'mine', type: 'module' });
      await expect(claimOutputPackage(outDir)).rejects.toThrow(/sets "type": "module".*--out-dir/);
    });
  });

  describe('markCompiledFilesCommonJs', () => {
    it('writes nothing in a CommonJS project', async () => {
      await writePackage(project, { name: 'app' });
      await markCompiledFilesCommonJs(outDir, outDir);
      expect(await outputPackage()).toBeNull();
    });

    it('marks the output of an ES module project', async () => {
      await writePackage(project, { name: 'app', type: 'module' });
      await markCompiledFilesCommonJs(outDir, path.join(outDir, 'src'));
      expect(await outputPackage()).toEqual({ type: 'commonjs' });
    });

    it('marks each package.json tsc copied, and keeps what the sources read from it', async () => {
      const emittedEntryDir = path.join(outDir, 'apps', 'orders', 'src');
      await mkdir(emittedEntryDir, { recursive: true });
      await writePackage(project, { name: 'app', type: 'module' });
      await writePackage(outDir, { name: 'app', type: 'module' });
      await writePackage(path.join(outDir, 'apps', 'orders'), { version: '1.2.3', type: 'module' });

      await markCompiledFilesCommonJs(outDir, emittedEntryDir);

      expect(await outputPackage()).toEqual({ name: 'app', type: 'commonjs' });
      expect(await readJSON(path.join(outDir, 'apps', 'orders', 'package.json'))).toEqual({
        version: '1.2.3',
        type: 'commonjs',
      });
    });
  });

  it('lists the declared runtime packages, and as optional what else the bundles import', async () => {
    await writePackage(project, {
      dependencies: { '@frontmcp/sdk': '^2.0.0', sharp: '^1.0.0' },
      devDependencies: { '@modelcontextprotocol/client': '^2.6.0' },
      optionalDependencies: { ioredis: '^5.0.0' },
    });
    await installPackage('sharp', '1.4.0');
    await installPackage('@acme/native', '3.0.0');

    const imports = ['node:fs', 'path', './app.bundle.js', '@frontmcp/sdk/auth', 'sharp', '@acme/native/x', 'missing'];
    const { dependencies, optionalDependencies } = await outputDependencies(project, imports);

    expect(dependencies).toEqual({
      '@frontmcp/sdk': '^2.0.0',
      'reflect-metadata': expect.any(String),
      '@modelcontextprotocol/client': '^2.6.0',
      sharp: '1.4.0',
    });
    expect(optionalDependencies).toEqual({ ioredis: '^5.0.0', '@acme/native': '3.0.0' });
  });

  it('lists the FrontMCP packages with the versions the project has, so an install brings one copy of each', async () => {
    await writePackage(project, {
      dependencies: { '@frontmcp/sdk': '^2.0.0', '@frontmcp/adapter-openapi': '^2.0.0' },
      optionalDependencies: { '@frontmcp/storage-sqlite': '^2.0.0' },
    });
    const packages = ['sdk', 'adapter-openapi', 'utils', 'storage-sqlite'].map((name) => `@frontmcp/${name}`);
    for (const name of packages) await installPackage(name, '2.0.1');

    const { dependencies, optionalDependencies } = await outputDependencies(project, packages);

    expect({ ...dependencies, ...optionalDependencies }).toEqual({
      ...Object.fromEntries(packages.map((name) => [name, '2.0.1'])),
      'reflect-metadata': expect.any(String),
    });
  });

  it('asks for the MCP client a CLI needs, before anything is built', async () => {
    await expect(assertClientInstalled(project)).rejects.toThrow('npm install @modelcontextprotocol/client');
    await installPackage('@modelcontextprotocol/client', '2.6.0');
    await expect(assertClientInstalled(project)).resolves.toBeUndefined();
  });
});
