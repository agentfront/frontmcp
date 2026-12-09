// libs/cli/src/commands/dev/__tests__/test.spec.ts
//
// Unit tests for `generateJestConfig` (issue #402).
//
// Issue #402 had two layers:
//   1. The injected `transform` regex `^.+\\.[tj]s$` skipped `.tsx`. Even when
//      it matched, the SWC parser was `typescript` without `tsx: true`, so JSX
//      syntax failed to parse.
//   2. The `testMatch` only included `e2e/**/*.e2e.ts(x)?` patterns, missing
//      colocated `*.spec.ts(x)` files (the CLAUDE.md convention).
//
// These tests lock in the post-fix shape so a future refactor can't silently
// drop `.tsx` support or the unit-test patterns.

import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { type ParsedArgs } from '../../../core/args';
import {
  buildJestArgs,
  buildTestChildEnv,
  buildTransformIgnorePatterns,
  findUserJestConfig,
  generateJestConfig,
  resolveSwcJestTransformer,
  writeGeneratedJestConfig,
} from '../test';

type JestConfig = {
  testEnvironment: string;
  rootDir: string;
  testMatch: string[];
  transform: Record<string, [string, Record<string, unknown>]>;
  moduleFileExtensions: string[];
  testTimeout: number;
  collectCoverage: boolean;
  collectCoverageFrom?: string[];
  transformIgnorePatterns: string[];
  testPathIgnorePatterns: string[];
  verbose: boolean;
};

/** True when Jest would SKIP transforming `filePath` under `patterns`. */
const isIgnored = (patterns: string[], filePath: string): boolean =>
  patterns.some((pattern) => new RegExp(pattern).test(filePath));

const makeOpts = (overrides: Partial<ParsedArgs> = {}): ParsedArgs => ({
  _: ['test'],
  ...overrides,
});

describe('generateJestConfig (issue #402)', () => {
  describe('testMatch', () => {
    it('includes colocated *.spec.ts and *.spec.tsx under src/', () => {
      const cfg = generateJestConfig('/proj', makeOpts()) as JestConfig;
      expect(cfg.testMatch).toEqual(expect.arrayContaining(['<rootDir>/src/**/*.spec.ts']));
      expect(cfg.testMatch).toEqual(expect.arrayContaining(['<rootDir>/src/**/*.spec.tsx']));
    });

    it('includes __tests__/ specs (.ts and .tsx)', () => {
      const cfg = generateJestConfig('/proj', makeOpts()) as JestConfig;
      expect(cfg.testMatch).toEqual(expect.arrayContaining(['<rootDir>/**/__tests__/**/*.spec.ts']));
      expect(cfg.testMatch).toEqual(expect.arrayContaining(['<rootDir>/**/__tests__/**/*.spec.tsx']));
    });

    it('includes the e2e .e2e.spec.ts(x) patterns (per CLAUDE.md convention)', () => {
      const cfg = generateJestConfig('/proj', makeOpts()) as JestConfig;
      expect(cfg.testMatch).toEqual(expect.arrayContaining(['<rootDir>/e2e/**/*.e2e.spec.ts']));
      expect(cfg.testMatch).toEqual(expect.arrayContaining(['<rootDir>/e2e/**/*.e2e.spec.tsx']));
    });

    it('does NOT include non-spec `.e2e.ts(x)` patterns (CodeRabbit PR #425)', () => {
      const cfg = generateJestConfig('/proj', makeOpts()) as JestConfig;
      // The repo convention is strictly `.e2e.spec.ts(x)` — matching `.e2e.ts`
      // would let stragglers that violate the convention slip through.
      expect(cfg.testMatch).not.toEqual(expect.arrayContaining(['<rootDir>/e2e/**/*.e2e.ts']));
      expect(cfg.testMatch).not.toEqual(expect.arrayContaining(['<rootDir>/e2e/**/*.e2e.tsx']));
      expect(cfg.testMatch).not.toEqual(expect.arrayContaining(['<rootDir>/**/*.e2e.ts']));
      expect(cfg.testMatch).not.toEqual(expect.arrayContaining(['<rootDir>/**/*.e2e.tsx']));
    });
  });

  describe('transform', () => {
    it('uses a transform regex that matches both .ts/.js and .tsx/.jsx', () => {
      const cfg = generateJestConfig('/proj', makeOpts()) as JestConfig;
      const keys = Object.keys(cfg.transform);
      expect(keys).toHaveLength(1);
      const re = new RegExp(keys[0]);
      expect(re.test('/abs/path/foo.ts')).toBe(true);
      expect(re.test('/abs/path/foo.tsx')).toBe(true);
      expect(re.test('/abs/path/foo.js')).toBe(true);
      expect(re.test('/abs/path/foo.jsx')).toBe(true);
      expect(re.test('/abs/path/foo.md')).toBe(false);
    });

    it('configures SWC parser with tsx: true (JSX syntax usable in tests)', () => {
      const cfg = generateJestConfig('/proj', makeOpts()) as JestConfig;
      const swc = Object.values(cfg.transform)[0]?.[1] as {
        jsc?: { parser?: { syntax?: string; tsx?: boolean; decorators?: boolean } };
      };
      expect(swc?.jsc?.parser?.syntax).toBe('typescript');
      expect(swc?.jsc?.parser?.tsx).toBe(true);
      // Decorators must still work for `@Tool` etc.
      expect(swc?.jsc?.parser?.decorators).toBe(true);
    });

    it('enables the automatic JSX runtime (so React imports are implicit)', () => {
      const cfg = generateJestConfig('/proj', makeOpts()) as JestConfig;
      const swc = Object.values(cfg.transform)[0]?.[1] as {
        jsc?: { transform?: { react?: { runtime?: string }; legacyDecorator?: boolean; decoratorMetadata?: boolean } };
      };
      expect(swc?.jsc?.transform?.react?.runtime).toBe('automatic');
      // Existing decorator settings must remain intact.
      expect(swc?.jsc?.transform?.legacyDecorator).toBe(true);
      expect(swc?.jsc?.transform?.decoratorMetadata).toBe(true);
    });
  });

  describe('moduleFileExtensions', () => {
    it('includes both ts and tsx', () => {
      const cfg = generateJestConfig('/proj', makeOpts()) as JestConfig;
      expect(cfg.moduleFileExtensions).toEqual(expect.arrayContaining(['ts', 'tsx']));
    });
  });

  describe('coverage', () => {
    it('includes both .ts and .tsx in collectCoverageFrom when coverage is on', () => {
      const cfg = generateJestConfig('/proj', makeOpts({ coverage: true })) as JestConfig;
      expect(cfg.collectCoverageFrom).toEqual(expect.arrayContaining(['<rootDir>/src/**/*.ts']));
      expect(cfg.collectCoverageFrom).toEqual(expect.arrayContaining(['<rootDir>/src/**/*.tsx']));
      // ...and excludes specs from both extensions.
      expect(cfg.collectCoverageFrom).toEqual(expect.arrayContaining(['!<rootDir>/src/**/*.spec.ts']));
      expect(cfg.collectCoverageFrom).toEqual(expect.arrayContaining(['!<rootDir>/src/**/*.spec.tsx']));
    });

    it('omits coverage config when coverage flag is unset', () => {
      const cfg = generateJestConfig('/proj', makeOpts()) as JestConfig;
      expect(cfg.collectCoverage).toBe(false);
      expect(cfg.collectCoverageFrom).toBeUndefined();
    });
  });

  describe('rootDir + timeout', () => {
    it('passes cwd through as rootDir', () => {
      const cfg = generateJestConfig('/abs/path/to/proj', makeOpts()) as JestConfig;
      expect(cfg.rootDir).toBe('/abs/path/to/proj');
    });

    it('honors the --timeout option', () => {
      const cfg = generateJestConfig('/proj', makeOpts({ timeout: 30_000 })) as JestConfig;
      expect(cfg.testTimeout).toBe(30_000);
    });

    it('defaults timeout to 60_000', () => {
      const cfg = generateJestConfig('/proj', makeOpts()) as JestConfig;
      expect(cfg.testTimeout).toBe(60_000);
    });
  });
});

describe('the @frontmcp/testing jest preset', () => {
  const SHARED_KEYS = [
    'testEnvironment',
    'transform',
    'moduleFileExtensions',
    'testTimeout',
    'testMatch',
    'transformIgnorePatterns',
    'testPathIgnorePatterns',
    'collectCoverage',
    'verbose',
  ] as const;

  const pickSharedKeys = (config: JestConfig) => Object.fromEntries(SHARED_KEYS.map((key) => [key, config[key]]));

  it('carries the config frontmcp test injects, so a jest.config built on it runs the same', () => {
    const preset = require('@frontmcp/testing/jest-preset') as JestConfig;
    const [presetTransformer] = Object.values(preset.transform)[0];
    const injected = generateJestConfig('/proj', makeOpts(), undefined, presetTransformer) as JestConfig;

    expect(pickSharedKeys(preset)).toEqual(pickSharedKeys(injected));
  });
});

describe('buildTransformIgnorePatterns (issue #519)', () => {
  // pnpm installs into a symlinked store, so the real path Jest resolves is
  // `node_modules/.pnpm/<name>@<version>/node_modules/<name>/...`. The old
  // `node_modules/(?!(jose)/)` matched at the FIRST `node_modules/` — followed
  // by `.pnpm/` — so jose was never transformed and the run died with
  // `SyntaxError: Unexpected token 'export'`.
  const NPM_JOSE = '/proj/node_modules/jose/dist/webapi/index.js';
  const NPM_LODASH = '/proj/node_modules/lodash/index.js';
  const PNPM_JOSE = '/proj/node_modules/.pnpm/jose@6.2.3/node_modules/jose/dist/webapi/index.js';
  const PNPM_LODASH = '/proj/node_modules/.pnpm/lodash@4.17.21/node_modules/lodash/index.js';

  it('transforms jose under the flat npm/yarn layout', () => {
    expect(isIgnored(buildTransformIgnorePatterns(), NPM_JOSE)).toBe(false);
  });

  it("transforms jose under pnpm's .pnpm store layout", () => {
    expect(isIgnored(buildTransformIgnorePatterns(), PNPM_JOSE)).toBe(false);
  });

  it('still ignores unrelated packages under both layouts', () => {
    const patterns = buildTransformIgnorePatterns();
    expect(isIgnored(patterns, NPM_LODASH)).toBe(true);
    expect(isIgnored(patterns, PNPM_LODASH)).toBe(true);
  });

  it('never ignores the user own sources', () => {
    expect(isIgnored(buildTransformIgnorePatterns(), '/proj/src/tools/add.tool.ts')).toBe(false);
  });

  it('matches Windows paths, where separators are backslashes', () => {
    const patterns = buildTransformIgnorePatterns();
    expect(isIgnored(patterns, 'C:\\proj\\node_modules\\jose\\dist\\index.js')).toBe(false);
    expect(isIgnored(patterns, 'C:\\proj\\node_modules\\.pnpm\\jose@6.2.3\\node_modules\\jose\\dist\\index.js')).toBe(
      false,
    );
    expect(isIgnored(patterns, 'C:\\proj\\node_modules\\lodash\\index.js')).toBe(true);
  });

  it('adds packages from test.esmPackages while keeping the built-in jose', () => {
    const patterns = buildTransformIgnorePatterns(['nanoid']);
    expect(isIgnored(patterns, '/proj/node_modules/nanoid/index.js')).toBe(false);
    expect(isIgnored(patterns, '/proj/node_modules/.pnpm/nanoid@5.0.9/node_modules/nanoid/index.js')).toBe(false);
    expect(isIgnored(patterns, PNPM_JOSE)).toBe(false);
    expect(isIgnored(patterns, PNPM_LODASH)).toBe(true);
  });

  it('handles scoped package names under both layouts', () => {
    const patterns = buildTransformIgnorePatterns(['@noble/hashes']);
    expect(isIgnored(patterns, '/proj/node_modules/@noble/hashes/sha2.js')).toBe(false);
    expect(isIgnored(patterns, '/proj/node_modules/.pnpm/@noble+hashes@1.7.1/node_modules/@noble/hashes/sha2.js')).toBe(
      false,
    );
    expect(isIgnored(patterns, '/proj/node_modules/@noble/curves/ed25519.js')).toBe(true);
  });

  it('transforms the @noble packages CodeCall pulls in without any configuration (#660)', () => {
    const patterns = buildTransformIgnorePatterns();
    expect(isIgnored(patterns, '/proj/node_modules/@noble/hashes/sha2.js')).toBe(false);
    expect(isIgnored(patterns, '/proj/node_modules/@noble/ciphers/aes.js')).toBe(false);
    expect(
      isIgnored(patterns, '/proj/node_modules/.pnpm/@noble+ciphers@1.0.0/node_modules/@noble/ciphers/aes.js'),
    ).toBe(false);
  });

  it('transforms entities, which the @frontmcp/uipack sanitizer loads, without any configuration', () => {
    const patterns = buildTransformIgnorePatterns();
    expect(isIgnored(patterns, '/proj/node_modules/entities/dist/index.js')).toBe(false);
    expect(isIgnored(patterns, '/proj/node_modules/.pnpm/entities@9.0.0/node_modules/entities/dist/index.js')).toBe(
      false,
    );
  });

  it('transforms a package npm nested under another one, and nothing else in that package', () => {
    const patterns = buildTransformIgnorePatterns();
    expect(isIgnored(patterns, '/proj/node_modules/@frontmcp/uipack/node_modules/entities/dist/index.js')).toBe(false);
    expect(isIgnored(patterns, '/proj/node_modules/@frontmcp/auth/node_modules/jose/dist/webapi/index.js')).toBe(false);
    expect(isIgnored(patterns, 'C:\\proj\\node_modules\\@frontmcp\\uipack\\node_modules\\entities\\index.js')).toBe(
      false,
    );
    expect(isIgnored(patterns, '/proj/node_modules/@frontmcp/uipack/dist/index.js')).toBe(true);
    expect(isIgnored(patterns, '/proj/node_modules/entities/node_modules/lodash/index.js')).toBe(true);
  });

  it('escapes regex metacharacters in package names', () => {
    const patterns = buildTransformIgnorePatterns(['pkg.with+meta']);
    expect(() => patterns.map((pattern) => new RegExp(pattern))).not.toThrow();
    expect(isIgnored(patterns, '/proj/node_modules/pkg.with+meta/index.js')).toBe(false);
    expect(isIgnored(patterns, '/proj/node_modules/pkgxwithxmeta/index.js')).toBe(true);
  });

  it('deduplicates jose when it is also listed in test.esmPackages', () => {
    expect(buildTransformIgnorePatterns(['jose'])).toEqual(buildTransformIgnorePatterns());
  });

  it('is wired into the generated config, honoring test.esmPackages', () => {
    const cfg = generateJestConfig('/proj', makeOpts(), { esmPackages: ['nanoid'] }) as JestConfig;
    expect(isIgnored(cfg.transformIgnorePatterns, PNPM_JOSE)).toBe(false);
    expect(isIgnored(cfg.transformIgnorePatterns, '/proj/node_modules/nanoid/index.js')).toBe(false);
    expect(isIgnored(cfg.transformIgnorePatterns, PNPM_LODASH)).toBe(true);
  });
});

describe('findUserJestConfig (issue #402)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(tmpdir(), 'fix-402-find-cfg-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('returns undefined when no config file exists', async () => {
    expect(await findUserJestConfig(tmpDir)).toBeUndefined();
  });

  it('picks up jest.config.ts when present', async () => {
    const p = path.join(tmpDir, 'jest.config.ts');
    await writeFile(p, 'export default {};');
    expect(await findUserJestConfig(tmpDir)).toBe(p);
  });

  it('picks up jest.config.js when present', async () => {
    const p = path.join(tmpDir, 'jest.config.js');
    await writeFile(p, 'module.exports = {};');
    expect(await findUserJestConfig(tmpDir)).toBe(p);
  });

  it('picks up jest.config.json when present', async () => {
    const p = path.join(tmpDir, 'jest.config.json');
    await writeFile(p, '{}');
    expect(await findUserJestConfig(tmpDir)).toBe(p);
  });

  it("prefers .ts over .js when both are present (matches Jest's own resolution)", async () => {
    const ts = path.join(tmpDir, 'jest.config.ts');
    const js = path.join(tmpDir, 'jest.config.js');
    await writeFile(ts, 'export default {};');
    await writeFile(js, 'module.exports = {};');
    expect(await findUserJestConfig(tmpDir)).toBe(ts);
  });

  it("prefers .js over .mjs/.cjs/.json (matches Jest's own resolution)", async () => {
    const js = path.join(tmpDir, 'jest.config.js');
    const mjs = path.join(tmpDir, 'jest.config.mjs');
    const cjs = path.join(tmpDir, 'jest.config.cjs');
    const json = path.join(tmpDir, 'jest.config.json');
    await writeFile(js, 'module.exports = {};');
    await writeFile(mjs, 'export default {};');
    await writeFile(cjs, 'module.exports = {};');
    await writeFile(json, '{}');
    expect(await findUserJestConfig(tmpDir)).toBe(js);
  });
});

describe('buildJestArgs (issue #402)', () => {
  const base = ['jest', '--config', '/tmp/cfg.json'];

  it('returns just [jest, --config, <path>] for default opts', () => {
    expect(buildJestArgs('/tmp/cfg.json', { _: ['test'] })).toEqual(base);
  });

  it('appends --runInBand when opts.runInBand', () => {
    const args = buildJestArgs('/tmp/cfg.json', { _: ['test'], runInBand: true });
    expect(args).toEqual([...base, '--runInBand']);
  });

  it('appends --watch when opts.watch', () => {
    const args = buildJestArgs('/tmp/cfg.json', { _: ['test'], watch: true });
    expect(args).toEqual([...base, '--watch']);
  });

  it('appends --verbose when opts.verbose', () => {
    const args = buildJestArgs('/tmp/cfg.json', { _: ['test'], verbose: true });
    expect(args).toEqual([...base, '--verbose']);
  });

  it('appends --coverage when opts.coverage', () => {
    const args = buildJestArgs('/tmp/cfg.json', { _: ['test'], coverage: true });
    expect(args).toEqual([...base, '--coverage']);
  });

  it('appends positional patterns after the flags', () => {
    const args = buildJestArgs('/tmp/cfg.json', { _: ['test'], runInBand: true }, ['some-pattern', 'another']);
    expect(args).toEqual([...base, '--runInBand', 'some-pattern', 'another']);
  });

  it('combines all flags + patterns in order', () => {
    const args = buildJestArgs(
      '/tmp/cfg.json',
      { _: ['test'], runInBand: true, watch: true, verbose: true, coverage: true },
      ['my-spec'],
    );
    expect(args).toEqual([...base, '--runInBand', '--watch', '--verbose', '--coverage', 'my-spec']);
  });
});

describe('buildTestChildEnv (issue #540)', () => {
  it('forwards the config env overlay to the Jest child', () => {
    const env = buildTestChildEnv({
      effectiveEnv: { FROM_CONFIG: 'overlay' },
      baseEnv: { PATH: '/usr/bin' },
    });

    expect(env['FROM_CONFIG']).toBe('overlay');
    expect(env['PATH']).toBe('/usr/bin');
  });

  it('lets the real environment win over a config overlay, matching dev', () => {
    // `.env` values are loaded into process.env without overriding the OS/CI
    // environment, so this ordering is what keeps CI secrets authoritative.
    const env = buildTestChildEnv({
      effectiveEnv: { API_KEY: 'from-config' },
      baseEnv: { API_KEY: 'from-ci' },
    });

    expect(env['API_KEY']).toBe('from-ci');
  });

  it('does not force --experimental-vm-modules, which would break transformed ESM-only dependencies', () => {
    const env = buildTestChildEnv({ effectiveEnv: {}, baseEnv: { NODE_OPTIONS: '--max-old-space-size=4096' } });
    expect(env['NODE_OPTIONS']).toBe('--max-old-space-size=4096');
    expect(buildTestChildEnv({ effectiveEnv: {}, baseEnv: { PATH: '/usr/bin' } })['NODE_OPTIONS']).toBeUndefined();
  });

  it('passes through a variable that only the real environment has', () => {
    const env = buildTestChildEnv({ effectiveEnv: {}, baseEnv: { LOADED_FROM_DOTENV: 'yes' } });

    expect(env['LOADED_FROM_DOTENV']).toBe('yes');
  });
});

describe('resolveSwcJestTransformer (issue #680)', () => {
  const resolverFor = (available: Record<string, string>) =>
    jest.fn((id: string, options: { paths: string[] }) => {
      const hit = available[`${id}@${options.paths[0]}`];
      if (!hit) throw new Error(`Cannot find module '${id}'`);
      return hit;
    });

  it("prefers the project's own @swc/jest", () => {
    const resolve = resolverFor({ '@swc/jest@/proj': '/proj/node_modules/@swc/jest/index.js' });
    expect(resolveSwcJestTransformer('/proj', resolve)).toBe('/proj/node_modules/@swc/jest/index.js');
  });

  it('falls back to the @swc/jest that @frontmcp/testing brings (bare or pnpm project)', () => {
    const testingDir = '/proj/node_modules/.pnpm/@frontmcp+testing/node_modules/@frontmcp/testing';
    const resolve = resolverFor({
      '@frontmcp/testing/package.json@/proj': `${testingDir}/package.json`,
      [`@swc/jest@${testingDir}`]: '/proj/node_modules/.pnpm/@swc+jest/node_modules/@swc/jest/index.js',
    });
    expect(resolveSwcJestTransformer('/proj', resolve)).toBe(
      '/proj/node_modules/.pnpm/@swc+jest/node_modules/@swc/jest/index.js',
    );
  });

  it('returns undefined when neither the project nor @frontmcp/testing has it', () => {
    expect(resolveSwcJestTransformer('/proj', resolverFor({}))).toBeUndefined();
  });

  it('resolves the real transformer of this workspace with the default resolver', () => {
    expect(resolveSwcJestTransformer(process.cwd())).toMatch(/@swc[/\\]jest/);
  });

  it('writes the resolved transformer into the config, and inlines SWC helpers', () => {
    const cfg = generateJestConfig('/proj', makeOpts(), undefined, '/abs/@swc/jest/index.js') as JestConfig;
    const [transformer, options] = Object.values(cfg.transform)[0];
    expect(transformer).toBe('/abs/@swc/jest/index.js');
    // External helpers would need `@swc/helpers` resolvable from every test file
    expect((options as { jsc: { externalHelpers: boolean } }).jsc.externalHelpers).toBe(false);
  });
});

describe('writeGeneratedJestConfig', () => {
  it('writes the config into a new folder of the temp directory that only this user can open, and removes it', async () => {
    const first = await writeGeneratedJestConfig({ rootDir: '/project' });
    const second = await writeGeneratedJestConfig({ rootDir: '/project' });
    try {
      const folder = path.dirname(first.configPath);
      expect(path.dirname(folder)).toBe(path.resolve(tmpdir()));
      expect(path.dirname(second.configPath)).not.toBe(folder);
      if (process.platform !== 'win32') expect((await stat(folder)).mode & 0o777).toBe(0o700);
      expect(JSON.parse(await readFile(first.configPath, 'utf-8'))).toEqual({ rootDir: '/project' });

      await first.remove();

      await expect(stat(folder)).rejects.toThrow(/ENOENT/);
    } finally {
      await first.remove();
      await second.remove();
    }
  });
});
