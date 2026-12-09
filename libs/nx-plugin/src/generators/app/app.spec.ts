import { readJson, updateJson, type Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

import { jestTransformIgnorePatterns } from '../../utils/jest-config';
import { appGenerator } from './app';

/** The `transformIgnorePatterns` array of a generated Jest config. */
function readTransformIgnorePatterns(config: string): string[] {
  const literal = /transformIgnorePatterns: (\[.*\]),$/m.exec(config)?.[1] ?? '[]';
  return new Function(`return ${literal}`)() as string[];
}

describe('app generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('should generate app files in apps/<name>/', async () => {
    await appGenerator(tree, { name: 'demo', skipFormat: true });

    expect(tree.exists('apps/demo/src/main.ts')).toBe(true);
    expect(tree.exists('apps/demo/src/demo.app.ts')).toBe(true);
    expect(tree.exists('apps/demo/src/tools/hello.tool.ts')).toBe(true);
    expect(tree.exists('apps/demo/project.json')).toBe(true);
    expect(tree.exists('apps/demo/tsconfig.json')).toBe(true);
    expect(tree.exists('apps/demo/tsconfig.lib.json')).toBe(true);
    expect(tree.exists('apps/demo/tsconfig.spec.json')).toBe(true);
    expect(tree.exists('apps/demo/jest.config.cjs')).toBe(true);
  });

  it('should use custom directory when provided', async () => {
    await appGenerator(tree, { name: 'demo', directory: 'custom/path/demo', skipFormat: true });

    expect(tree.exists('custom/path/demo/src/main.ts')).toBe(true);
    expect(tree.exists('custom/path/demo/project.json')).toBe(true);
  });

  it('should set correct project name in project.json', async () => {
    await appGenerator(tree, { name: 'my-app', skipFormat: true });

    const projectJson = readJson(tree, 'apps/my-app/project.json');
    expect(projectJson.name).toBe('my-app');
    expect(projectJson.projectType).toBe('application');
  });

  it('should include FrontMCP executors in project.json', async () => {
    await appGenerator(tree, { name: 'demo', skipFormat: true });

    const projectJson = readJson(tree, 'apps/demo/project.json');
    expect(projectJson.targets.build.executor).toBe('@frontmcp/nx:build');
    expect(projectJson.targets.dev.executor).toBe('@frontmcp/nx:dev');
    expect(projectJson.targets.serve.executor).toBe('@frontmcp/nx:serve');
    expect(projectJson.targets.test.executor).toBe('@frontmcp/nx:test');
    expect(projectJson.targets.inspector.executor).toBe('@frontmcp/nx:inspector');
  });

  it('should generate main.ts with correct class name', async () => {
    await appGenerator(tree, { name: 'my-app' });

    const mainContent = tree.read('apps/my-app/src/main.ts', 'utf-8');
    expect(mainContent).toContain("import { MyAppApp } from './my-app.app'");
    expect(mainContent).toContain('apps: [MyAppApp]');
  });

  describe('discover (#1845)', () => {
    it('lists the tools in the app and writes no discover files by default', async () => {
      await appGenerator(tree, { name: 'demo', skipFormat: true });

      expect(tree.read('apps/demo/src/demo.app.ts', 'utf-8')).toContain('tools: [HelloTool]');
      expect(tree.exists('apps/demo/frontmcp.config.ts')).toBe(false);
      expect(tree.exists('apps/demo/src/discovered.generated.ts')).toBe(false);
    });

    it('registers the discovered files instead of a tools list', async () => {
      await appGenerator(tree, { name: 'my-app', skipFormat: true, discover: true });

      const app = tree.read('apps/my-app/src/my-app.app.ts', 'utf-8');
      expect(app).toContain("import { discovered } from './discovered.generated';");
      expect(app).toContain('discover: discovered,');
      expect(app).toContain('export class MyAppApp {}');
      expect(app).not.toContain('HelloTool');
      expect(tree.exists('apps/my-app/src/tools/hello.tool.ts')).toBe(true);
    });

    it('writes the generated file for the sample tool, so typecheck passes before the first build', async () => {
      await appGenerator(tree, { name: 'demo', skipFormat: true, discover: true });

      const generated = tree.read('apps/demo/src/discovered.generated.ts', 'utf-8');
      expect(generated).toContain("import tool0 from './tools/hello.tool';");
      expect(generated).toContain("{ file: 'src/tools/hello.tool.ts', entry: tool0 },");
      expect(generated).not.toContain('hello.tool.spec');
    });

    it('writes a frontmcp.config.ts with discover on, beside project.json where the executors run the CLI', async () => {
      await appGenerator(tree, { name: 'my-app', skipFormat: true, discover: true });

      const config = tree.read('apps/my-app/frontmcp.config.ts', 'utf-8');
      expect(config).toContain("import { defineConfig } from 'frontmcp';");
      expect(config).toContain("name: 'my-app',");
      expect(config).toContain("entry: './src/main.ts',");
      expect(config).toContain("deployments: [{ target: 'node' }],");
      expect(config).toContain('discover: true,');
      expect(tree.exists('apps/my-app/project.json')).toBe(true);
    });

    it('writes the discover files into a custom directory and a nested workspace', async () => {
      await appGenerator(tree, { name: 'demo', directory: 'my-ws/apps/demo', workspaceRoot: 'my-ws', discover: true });

      expect(tree.exists('my-ws/apps/demo/frontmcp.config.ts')).toBe(true);
      expect(tree.exists('my-ws/apps/demo/src/discovered.generated.ts')).toBe(true);
    });
  });

  it('should parse tags correctly', async () => {
    await appGenerator(tree, { name: 'demo', tags: 'scope:apps, type:demo', skipFormat: true });

    const projectJson = readJson(tree, 'apps/demo/project.json');
    expect(projectJson.tags).toContain('scope:apps');
    expect(projectJson.tags).toContain('type:demo');
  });

  it('should export default', async () => {
    const mod = await import('./app');
    expect(mod.default).toBe(appGenerator);
  });

  describe('project layout', () => {
    it('emits a package.json so `frontmcp build` can name the project', async () => {
      await appGenerator(tree, { name: 'demo', skipFormat: true });

      expect(readJson(tree, 'apps/demo/package.json')).toMatchObject({ name: 'demo', private: true });
    });

    it('maps tsconfig path aliases in the jest config from the right depth', async () => {
      await appGenerator(tree, { name: 'deep', directory: 'apps/team/deep', skipFormat: true });

      const jestConfig = tree.read('apps/team/deep/jest.config.cjs', 'utf-8') ?? '';
      expect(jestConfig).toContain("join(__dirname, '../../../')");
      expect(jestConfig).toContain('moduleNameMapper');
    });

    it.each([
      '/proj/node_modules/entities/dist/index.js',
      '/proj/node_modules/@frontmcp/uipack/node_modules/entities/dist/index.js',
      '/proj/node_modules/.pnpm/entities@9.0.0/node_modules/entities/dist/index.js',
      'C:\\proj\\node_modules\\@frontmcp\\uipack\\node_modules\\entities\\dist\\index.js',
      '/proj/node_modules/@frontmcp/auth/node_modules/jose/dist/webapi/index.js',
    ])('transforms the ESM-only dependency at %s, nested installs included', async (filePath) => {
      await appGenerator(tree, { name: 'demo', skipFormat: true });

      const config = tree.read('apps/demo/jest.config.cjs', 'utf-8') ?? '';
      expect(config).toContain(`transformIgnorePatterns: ${jestTransformIgnorePatterns()},`);
      const patterns = readTransformIgnorePatterns(config);
      expect(patterns.some((pattern) => new RegExp(pattern).test(filePath))).toBe(false);
      expect(
        patterns.some((pattern) => new RegExp(pattern).test('/proj/node_modules/entities/node_modules/x/i.js')),
      ).toBe(true);
    });

    it('sets sourceRoot relative to the workspace, without the scaffold folder', async () => {
      await appGenerator(tree, {
        name: 'demo',
        directory: 'my-project/apps/demo',
        workspaceRoot: 'my-project',
        skipFormat: true,
      });

      const projectJson = readJson(tree, 'my-project/apps/demo/project.json');
      expect(projectJson.sourceRoot).toBe('apps/demo/src');
      expect(projectJson.$schema).toBe('../../node_modules/nx/schemas/project-schema.json');
    });

    it('extends the base tsconfig from any directory depth', async () => {
      await appGenerator(tree, { name: 'deep', directory: 'apps/team/platform/deep', skipFormat: true });

      expect(readJson(tree, 'apps/team/platform/deep/tsconfig.json').extends).toBe('../../../../tsconfig.base.json');
      expect(readJson(tree, 'apps/team/platform/deep/project.json').$schema).toBe(
        '../../../../node_modules/nx/schemas/project-schema.json',
      );
    });

    it('generates self-consistent compiler options so the CLI build does not hit TS5110', async () => {
      await appGenerator(tree, { name: 'demo', skipFormat: true });

      const { compilerOptions } = readJson(tree, 'apps/demo/tsconfig.json');
      expect(compilerOptions.module).toBe('commonjs');
      expect(compilerOptions.moduleResolution).toBe('node10');
      expect(compilerOptions.experimentalDecorators).toBe(true);
      expect(compilerOptions.emitDecoratorMetadata).toBe(true);
      // Cross-project imports compile from the workspace root (TypeScript 6 requires it: TS5011).
      expect(compilerOptions.rootDir).toBe('../../');
      expect(compilerOptions.customConditions).toBeUndefined();
    });

    it('resolves with bundler on TypeScript 6, which deprecates node10 (TS5107)', async () => {
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        devDependencies: { ...json.devDependencies, typescript: '~6.0.3' },
      }));
      await appGenerator(tree, { name: 'ts6', skipFormat: true });

      const { compilerOptions } = readJson(tree, 'apps/ts6/tsconfig.json');
      expect(compilerOptions.moduleResolution).toBe('bundler');
      expect(compilerOptions.ignoreDeprecations).toBeUndefined();
    });

    it('builds JavaScript in an Nx TS-solution workspace (TS5098, declaration-only emit)', async () => {
      tree.write(
        'tsconfig.base.json',
        JSON.stringify({
          compilerOptions: {
            composite: true,
            declarationMap: true,
            emitDeclarationOnly: true,
            module: 'nodenext',
            moduleResolution: 'nodenext',
            customConditions: ['@org/source'],
          },
        }),
      );
      await appGenerator(tree, { name: 'demo', skipFormat: true });

      const { compilerOptions } = readJson(tree, 'apps/demo/tsconfig.json');
      expect(compilerOptions).toMatchObject({
        module: 'commonjs',
        moduleResolution: 'node10',
        customConditions: null,
        composite: false,
        declarationMap: false,
        emitDeclarationOnly: false,
      });
    });

    it('type-checks with its own target instead of the inferred tsc --build one (TS5069)', async () => {
      await appGenerator(tree, { name: 'demo', skipFormat: true });

      expect(readJson(tree, 'apps/demo/tsconfig.json').nx).toEqual({ addTypecheckTarget: false });
      const { typecheck } = readJson(tree, 'apps/demo/project.json').targets;
      expect(typecheck).toMatchObject({
        executor: 'nx:run-commands',
        cache: true,
        options: {
          commands: ['tsc --noEmit -p tsconfig.lib.json', 'tsc --noEmit -p tsconfig.spec.json'],
          cwd: '{projectRoot}',
        },
      });
    });

    it('starts with a spec, so `nx test` finds tests', async () => {
      await appGenerator(tree, { name: 'demo', skipFormat: true });

      const spec = tree.read('apps/demo/src/tools/hello.tool.spec.ts', 'utf-8') ?? '';
      expect(spec).toContain("import HelloTool from './hello.tool'");
      expect(spec).toContain("toEqual({ message: 'Hello, Ada!' })");
    });

    it('makes build and test cacheable', async () => {
      await appGenerator(tree, { name: 'demo', skipFormat: true });

      const { targets } = readJson(tree, 'apps/demo/project.json');
      expect(targets.build.cache).toBe(true);
      expect(targets.test.cache).toBe(true);
      expect(targets.dev.cache).toBeUndefined();
    });

    it('generates a jest config that loads the FrontMCP test setup and needs no missing preset', async () => {
      await appGenerator(tree, { name: 'demo', skipFormat: true });

      const config = tree.read('apps/demo/jest.config.cjs', 'utf-8') ?? '';
      expect(config).toContain('@frontmcp/testing/setup');
      expect(config).not.toContain('jest.preset');
      expect(tree.exists('apps/demo/jest.config.ts')).toBe(false);
    });
  });
});
