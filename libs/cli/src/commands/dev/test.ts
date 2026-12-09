import { type ChildProcess } from 'child_process';
import * as os from 'os';
import * as path from 'path';

import { fileExists, mkdtemp, rm, writeFile } from '@frontmcp/utils';

import { resolveConfig, type TestConfig } from '../../config';
import { type ParsedArgs } from '../../core/args';
import { c } from '../../core/colors';
import { loadCommandEnv } from '../../shared/env';
import { projectToolCommand, spawnTool } from '../../shared/tool-command';

/**
 * Filenames in cwd that, when present, cause `frontmcp test` to delegate to
 * the user's own Jest config instead of injecting one. Order matters — Jest's
 * own resolution is `ts > js > mjs > cjs > json`.
 */
const USER_JEST_CONFIG_FILES = [
  'jest.config.ts',
  'jest.config.js',
  'jest.config.mjs',
  'jest.config.cjs',
  'jest.config.json',
];

export async function findUserJestConfig(cwd: string): Promise<string | undefined> {
  for (const name of USER_JEST_CONFIG_FILES) {
    const p = path.join(cwd, name);

    if (await fileExists(p)) return p;
  }
  return undefined;
}

/**
 * Build the args passed to `npx jest`. Extracted from `runTest` so the args
 * matrix can be unit-tested without spawning a subprocess.
 *
 * @internal
 */
export function buildJestArgs(configPath: string, opts: ParsedArgs, positionalPatterns: string[] = []): string[] {
  const args: string[] = ['jest', '--config', configPath];
  if (opts.runInBand) args.push('--runInBand');
  if (opts.watch) args.push('--watch');
  if (opts.verbose) args.push('--verbose');
  if (opts.coverage) args.push('--coverage');
  if (positionalPatterns.length > 0) args.push(...positionalPatterns);
  return args;
}

/**
 * ESM-only packages the injected Jest config must transpile rather than ignore.
 * `jose` ships as pure ESM and is reachable from the `@frontmcp/sdk` barrel, so
 * every scaffolded project needs it transformed.
 */
// `@noble/*` are ESM-only dependencies of CodeCall (via its crypto), so any spec that loads a CodeCall app needs them transformed.
// `entities` is ESM-only from v8 and decodes attributes in the `@frontmcp/uipack` sanitizer the SDK loads.
const DEFAULT_ESM_PACKAGES = ['jose', 'entities', '@noble/hashes', '@noble/ciphers'];

/** Matches either path separator so the patterns hold on Windows too. */
const PATH_SEPARATOR = '[/\\\\]';

function escapePackageName(name: string): string {
  return name
    .split('/')
    .map((segment) => segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join(PATH_SEPARATOR);
}

/**
 * Build `transformIgnorePatterns` that survive every package-manager layout.
 *
 * Issue #519: the previous pattern `node_modules/(?!(jose)/)` only worked when
 * the package was hoisted to the top-level `node_modules`. pnpm installs into a
 * symlinked store, so the real path Jest sees is
 * `node_modules/.pnpm/jose@6.2.3/node_modules/jose/dist/...`. The unanchored
 * regex matched at the FIRST `node_modules/` — followed by `.pnpm/`, not
 * `jose/` — so the lookahead passed, the file was ignored, and the run died
 * with `SyntaxError: Unexpected token 'export'`.
 *
 * npm can also nest a package under another one
 * (`node_modules/@frontmcp/uipack/node_modules/entities/...`), where the first
 * `node_modules/` is followed by `@frontmcp/`. So the regex only matches at the
 * last `node_modules/` of a path, where the allow-list applies to the package
 * the file belongs to, in a root, nested or pnpm install alike. Returned as
 * plain strings because the generated config is serialized to JSON before Jest
 * reads it.
 */
export function buildTransformIgnorePatterns(esmPackages: string[] = []): string[] {
  const packages = [...new Set([...DEFAULT_ESM_PACKAGES, ...esmPackages])];
  const allowList = packages.map(escapePackageName).join('|');
  return [`node_modules${PATH_SEPARATOR}(?!.*node_modules${PATH_SEPARATOR})(?!(${allowList})${PATH_SEPARATOR})`];
}

/**
 * Locate the `@swc/jest` transformer the injected config uses.
 *
 * Issue #680: the generated config named `'@swc/jest'`, which Jest resolves from the project root.
 * A bare project that installed only `@frontmcp/testing` failed with "Module @swc/jest in the
 * transform option was not found". `@frontmcp/testing` now depends on `@swc/jest`, and the transformer
 * is resolved here — from the project first (its own pinned version wins), then through
 * `@frontmcp/testing` — and written into the config as an absolute path, so it also works where the
 * package manager does not hoist it (pnpm).
 *
 * @returns the absolute path to `@swc/jest`, or `undefined` when neither location has it.
 * @internal
 */
export function resolveSwcJestTransformer(
  cwd: string,
  resolve: (id: string, options: { paths: string[] }) => string = require.resolve,
): string | undefined {
  const tryResolve = (id: string, from: string): string | undefined => {
    try {
      return resolve(id, { paths: [from] });
    } catch {
      return undefined;
    }
  };
  const fromProject = tryResolve('@swc/jest', cwd);
  if (fromProject) return fromProject;
  const testingPackage = tryResolve('@frontmcp/testing/package.json', cwd);
  return testingPackage ? tryResolve('@swc/jest', path.dirname(testingPackage)) : undefined;
}

/**
 * Generate Jest configuration programmatically.
 *
 * Issue #402: the original config (a) only ran `e2e/**` and `**\/*.e2e.ts`,
 * missing the `*.spec.ts(x)` colocated unit tests mandated by CLAUDE.md, and
 * (b) only transformed `.ts`/`.js` with a `typescript` parser, so any `.tsx`
 * file failed both the regex AND SWC's parser. This generator now:
 *   - matches both colocated unit specs and e2e specs (`.ts` + `.tsx`),
 *   - transforms `.tsx`/`.jsx` files with `tsx: true` and the automatic JSX
 *     runtime so React components are usable in tests,
 *   - exposes the helper for unit testing.
 *
 * `@frontmcp/testing`'s jest-preset.js mirrors this config; a test in `__tests__/test.spec.ts` fails when they differ.
 */
export function generateJestConfig(
  cwd: string,
  opts: ParsedArgs,
  testDefaults?: TestConfig,
  transformer = '@swc/jest',
): object {
  // Issue #400 — config defaults apply when CLI flags are absent.
  const testTimeout = opts.timeout ?? testDefaults?.timeoutMs ?? 60000;

  return {
    // Use Node.js environment for E2E tests
    testEnvironment: 'node',

    // Root directory for tests
    rootDir: cwd,

    // Match both colocated unit specs (`src/**/*.spec.ts(x)`,
    // `**/__tests__/**/*.spec.ts(x)`) AND e2e specs. The repo convention per
    // CLAUDE.md is `.spec.ts` (NOT `.test.ts`) for unit tests; `.e2e.spec.ts`
    // for e2e; `.pw.spec.ts` for Playwright; `.perf.spec.ts` for perf.
    //
    // CodeRabbit PR #425: removed `e2e/**/*.e2e.ts(x)` and `**/*.e2e.ts(x)`
    // patterns — the convention is strictly `.e2e.spec.ts(x)`, so matching
    // `.e2e.ts` would let stragglers that violate the convention slip
    // through discovery.
    testMatch: testDefaults?.testMatch ?? [
      '<rootDir>/src/**/*.spec.ts',
      '<rootDir>/src/**/*.spec.tsx',
      '<rootDir>/**/__tests__/**/*.spec.ts',
      '<rootDir>/**/__tests__/**/*.spec.tsx',
      '<rootDir>/e2e/**/*.e2e.spec.ts',
      '<rootDir>/e2e/**/*.e2e.spec.tsx',
    ],

    // Transform TypeScript files using @swc/jest for speed. Accepts both
    // `.ts/.js` and `.tsx/.jsx`; the SWC parser is set up with `tsx: true`
    // and the automatic JSX runtime so React components work without
    // additional setup.
    transform: {
      '^.+\\.[tj]sx?$': [
        transformer,
        {
          jsc: {
            target: 'es2022',
            parser: {
              syntax: 'typescript',
              tsx: true,
              decorators: true,
              dynamicImport: true,
            },
            transform: {
              decoratorMetadata: true,
              legacyDecorator: true,
              react: {
                runtime: 'automatic',
              },
            },
            keepClassNames: true,
            // Inline the helpers: external ones need `@swc/helpers` resolvable from every test file,
            // which a project that only installed `@frontmcp/testing` does not have.
            externalHelpers: false,
            loose: true,
          },
          module: {
            type: 'es6',
          },
          sourceMaps: true,
          swcrc: false,
        },
      ],
    },

    // File extensions to consider
    moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],

    // Test timeout
    testTimeout,

    // Setup files that run after Jest is initialized
    setupFilesAfterEnv: ['@frontmcp/testing/setup'],

    // Transform ESM-only packages (issue #519: pnpm/Windows aware)
    transformIgnorePatterns: buildTransformIgnorePatterns(testDefaults?.esmPackages),

    // Ignore patterns
    testPathIgnorePatterns: ['/node_modules/', '/dist/'],

    // Coverage settings (issue #400: CLI > config > false)
    collectCoverage: opts.coverage ?? testDefaults?.coverage ?? false,

    // Coverage configuration when enabled
    ...((opts.coverage ?? testDefaults?.coverage)
      ? {
          coverageDirectory: '<rootDir>/coverage',
          coverageReporters: ['text', 'lcov', 'json'],
          collectCoverageFrom: [
            '<rootDir>/src/**/*.ts',
            '<rootDir>/src/**/*.tsx',
            '!<rootDir>/src/**/*.spec.ts',
            '!<rootDir>/src/**/*.spec.tsx',
          ],
        }
      : {}),

    // Verbose output
    verbose: opts.verbose ?? true,
  };
}

/**
 * Build the environment handed to the spawned Jest child.
 *
 * Issue #540: `frontmcp dev` loaded `.env` / `.env.local` but `frontmcp test`
 * did not, so a spec reading `process.env.MY_API_KEY` saw nothing even though
 * the very same file worked in dev. Nothing errored — credential-gated suites
 * just skipped, or asserted against an unconfigured code path, and looked green.
 *
 * Precedence matches `dev`: config overlays (`env.shared` + `env.test`) first,
 * then the real environment — which already contains `.env` values, loaded
 * without overriding anything the OS or CI set. So CI secrets still win over a
 * local `.env`.
 *
 * @internal
 */
export function buildTestChildEnv(params: {
  effectiveEnv: Record<string, string>;
  baseEnv: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  return { ...params.effectiveEnv, ...params.baseEnv };
}

/**
 * Run E2E tests using Jest with auto-injected configuration.
 *
 * Usage:
 *   frontmcp test                    # Run E2E tests in current directory
 *   frontmcp test --runInBand        # Run tests sequentially (recommended for E2E)
 *   frontmcp test --watch            # Run tests in watch mode
 *   frontmcp test --verbose          # Show verbose output
 *   frontmcp test --timeout 60000    # Set test timeout (default: 60000ms)
 *   frontmcp test --no-env           # Skip .env loading for a hermetic run
 *   frontmcp test --replay calls.jsonl  # Replay a call recording against the project server
 */
/** Write the generated Jest config into a new folder of the temp directory that only this user can open; `remove` deletes it. */
export async function writeGeneratedJestConfig(
  config: object,
): Promise<{ configPath: string; remove: () => Promise<void> }> {
  const configDir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-jest-config-'));
  const configPath = path.join(configDir, 'jest.config.json');
  await writeFile(configPath, JSON.stringify(config, null, 2));
  return { configPath, remove: () => rm(configDir, { recursive: true, force: true }) };
}

export async function runTest(opts: ParsedArgs): Promise<void> {
  const { replay } = opts;
  if (replay !== undefined) {
    const { runReplay } = await import('./replay.js');
    return runReplay({ ...opts, replay });
  }
  const cwd = process.cwd();

  // Issue #540 — load `.env` / `.env.local` the same way `dev` does, before
  // resolving config so an overlay can reference them. `--no-env` opts out for
  // runs that must not see local credentials.
  if (opts.env !== false) {
    loadCommandEnv(cwd, 'test');
  }

  // Issue #400 — resolve frontmcp.config so `test.timeoutMs` /
  // `test.runInBand` / `test.coverage` / `test.testMatch` apply when the
  // user didn't pass the equivalent CLI flag.
  const resolved = await resolveConfig({
    cwd,
    mode: 'test',
    configPath: typeof opts.config === 'string' ? opts.config : undefined,
  });
  const testDefaults = resolved.config?.test;
  let stopDiscoverWatch = (): void => undefined;
  if (resolved.config?.discover) {
    const { startDiscovery } = await import('../discover/run-discover.js');
    stopDiscoverWatch = await startDiscovery(resolved.configDir ?? cwd, resolved.config, { watch: !!opts.watch });
  }
  const mergedOpts = {
    ...opts,
    runInBand: opts.runInBand ?? testDefaults?.runInBand,
    coverage: opts.coverage ?? testDefaults?.coverage,
    timeout: opts.timeout ?? testDefaults?.timeoutMs,
  } as ParsedArgs;

  // Issue #402: honor an existing `jest.config.{ts,js,mjs,cjs,json}` in cwd
  // by delegating to it instead of injecting our own config. Users who need
  // bespoke behaviour (custom transforms, projects, setup files, …) shouldn't
  // be forced to overlay it on top of our injection.
  const userConfig = await findUserJestConfig(cwd);

  // Issue #402: previously this command HARD-REQUIRED a `./e2e/` directory
  // and exited 1 otherwise — locking out projects that only have colocated
  // unit specs (the CLAUDE.md convention). The new testMatch covers both;
  // we only refuse to run when there's literally nowhere to look.
  //
  // CodeRabbit on PR #425: also accept `__tests__/`-only projects, since
  // `generateJestConfig` discovers `**/__tests__/**/*.spec.ts(x)` too. The
  // help text below matches the actual default discovery rules.
  const e2eDir = path.join(cwd, 'e2e');
  const srcDir = path.join(cwd, 'src');
  const testsDir = path.join(cwd, '__tests__');
  const hasE2EDir = await fileExists(e2eDir);
  const hasSrcDir = await fileExists(srcDir);
  const hasTestsDir = await fileExists(testsDir);

  if (!userConfig && !hasE2EDir && !hasSrcDir && !hasTestsDir) {
    console.error(c('red', 'No test sources found.'));
    console.error('');
    console.error('Expected one of:');
    console.error('  • a jest.config.{ts,js,mjs,cjs,json} in the current directory');
    console.error('  • a ./src/ directory with colocated *.spec.ts(x) files');
    console.error('  • a ./__tests__/ directory with *.spec.ts(x) files');
    console.error('  • a ./e2e/ directory with *.e2e.spec.ts(x) files');
    console.error('');
    console.error('Create one of those, then run:');
    console.error('  frontmcp test');
    process.exit(1);
  }

  // Build Jest arguments. With a user config, we delegate; otherwise we
  // write our generated config to a temp file and point Jest at it.
  let configPath: string | undefined;
  let removeGeneratedConfig: (() => Promise<void>) | undefined;
  if (!userConfig) {
    const transformer = resolveSwcJestTransformer(cwd);
    if (!transformer) {
      console.error(c('red', 'frontmcp test needs @swc/jest, which comes with @frontmcp/testing.'));
      console.error('');
      console.error('Install the test dependencies in this project:');
      console.error('  npm install -D @frontmcp/testing jest');
      process.exit(1);
    }
    const config = generateJestConfig(cwd, mergedOpts, testDefaults, transformer);
    ({ configPath, remove: removeGeneratedConfig } = await writeGeneratedJestConfig(config));
  }

  // Explicit narrowing avoids the non-null assertion on userConfig. By
  // construction, the branch above guarantees that exactly one of
  // `configPath` or `userConfig` is set when we get here — but TS can't
  // see through that flow, so an explicit guard keeps the type checker
  // honest without `!`.
  const selectedConfig = configPath ?? userConfig;
  if (!selectedConfig) {
    // Defensive: should be unreachable thanks to the no-sources check above.
    throw new Error('Internal error: no Jest config selected.');
  }
  // Positional test patterns: everything after the `test` command itself.
  const testPatterns = opts._.slice(1);
  const jestArgs = buildJestArgs(selectedConfig, mergedOpts, testPatterns);

  console.log(`${c('cyan', '[test]')} running tests in ${path.relative(process.cwd(), cwd) || '.'}`);
  if (resolved.configPath || resolved.configDir) {
    console.log(`${c('gray', '[test]')} config: ${resolved.configPath ?? resolved.configDir}`);
  }
  if (userConfig) {
    console.log(`${c('gray', '[test]')} using user Jest config: ${path.relative(cwd, userConfig)}`);
  } else {
    console.log(`${c('gray', '[test]')} using auto-injected Jest configuration`);
  }

  if (mergedOpts.runInBand) {
    console.log(`${c('gray', '[test]')} running tests sequentially (--runInBand)`);
  }

  if (mergedOpts.watch) {
    console.log(`${c('gray', '[test]')} watch mode enabled`);
  }

  if (mergedOpts.coverage) {
    console.log(`${c('gray', '[test]')} coverage collection enabled`);
  }

  console.log(`${c('gray', 'hint:')} press Ctrl+C to stop\n`);

  // Run the project's Jest with node, without a shell (npx when it is not
  // installed). #731 — on Windows `npx` alone does not start shell-less.
  const [, ...jestCliArgs] = jestArgs;
  const jest = spawnTool(projectToolCommand({ package: 'jest', npx: ['jest'] }, jestCliArgs, { from: [cwd] }), {
    stdio: 'inherit',
    cwd,
    // #540 — without an explicit env the child inherits process.env, which is
    // fine, but the config overlays (`env.shared` / `env.test`) would be lost.
    env: buildTestChildEnv({ effectiveEnv: resolved.effectiveEnv, baseEnv: process.env }),
  });

  // Handle cleanup
  const cleanup = async (proc?: ChildProcess) => {
    stopDiscoverWatch();
    try {
      if (proc) {
        proc.kill('SIGINT');
      }
    } catch {
      // ignore
    }
    // Clean up temp config file (only when we generated one — never the user's).
    if (removeGeneratedConfig) {
      try {
        await removeGeneratedConfig();
      } catch {
        // ignore
      }
    }
  };

  process.on('SIGINT', () => {
    cleanup(jest).finally(() => {
      process.exit(0);
    });
  });

  // Wait for Jest to complete
  try {
    await new Promise<void>((resolve, reject) => {
      jest.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`Jest exited with code ${code}`));
        }
      });
      jest.on('error', (err) => {
        reject(err);
      });
    });
  } finally {
    stopDiscoverWatch();
    // Clean up temp config file (only when we generated one — never the user's).
    if (removeGeneratedConfig) {
      try {
        await removeGeneratedConfig();
      } catch {
        // ignore
      }
    }
  }
}
