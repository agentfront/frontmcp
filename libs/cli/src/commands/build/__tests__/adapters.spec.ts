// file: libs/cli/src/commands/build/__tests__/adapters.spec.ts

import * as os from 'os';
import * as path from 'path';
import { mkdtemp, rm, writeFile } from '@frontmcp/utils';
import { ADAPTERS, nodeAdapter, lambdaAdapter, cloudflareAdapter, vercelAdapter, distributedAdapter } from '../adapters';
import { buildVercelJson } from '../adapters/vercel';

describe('Build Adapters', () => {
  describe('ADAPTERS registry', () => {
    it('should have node adapter', () => {
      expect(ADAPTERS.node).toBeDefined();
    });

    it('should have vercel adapter', () => {
      expect(ADAPTERS.vercel).toBeDefined();
    });

    it('should have lambda adapter', () => {
      expect(ADAPTERS.lambda).toBeDefined();
    });

    it('should have cloudflare adapter', () => {
      expect(ADAPTERS.cloudflare).toBeDefined();
    });
  });

  describe('nodeAdapter', () => {
    it('should have commonjs module format', () => {
      expect(nodeAdapter.moduleFormat).toBe('commonjs');
    });

    it('should return empty entry template', () => {
      expect(nodeAdapter.getEntryTemplate('./main.js')).toBe('');
    });

    it('should not require bundling', () => {
      expect(nodeAdapter.shouldBundle).toBeUndefined();
    });
  });

  describe('nodeAdapter Docker compatibility', () => {
    it('should not generate a setup template', () => {
      expect(nodeAdapter.getSetupTemplate).toBeUndefined();
    });

    it('should not have a config file or post-bundle hook', () => {
      expect(nodeAdapter.configFileName).toBeUndefined();
      expect(nodeAdapter.getConfig).toBeUndefined();
      expect(nodeAdapter.postBundle).toBeUndefined();
      expect(nodeAdapter.bundleOutput).toBeUndefined();
    });

    it('should produce no wrapper regardless of entry path', () => {
      expect(nodeAdapter.getEntryTemplate('./main.js')).toBe('');
      expect(nodeAdapter.getEntryTemplate('./dist/main.js')).toBe('');
    });
  });

  describe('lambdaAdapter', () => {
    // #368 round-3 — switched from 'esnext' to 'commonjs' to eliminate the
    // strict-ESM bundle problem (TS-emitted extensionless imports rejected
    // by rspack). Lambda's runtime accepts CJS handlers either way.
    it('should have commonjs module format', () => {
      expect(lambdaAdapter.moduleFormat).toBe('commonjs');
    });

    it('should require bundling', () => {
      expect(lambdaAdapter.shouldBundle).toBe(true);
    });

    it('should have bundle output filename', () => {
      expect(lambdaAdapter.bundleOutput).toBe('handler.cjs');
    });

    it('should generate setup template with FRONTMCP_SERVERLESS', () => {
      const setup = lambdaAdapter.getSetupTemplate?.();
      expect(setup).toContain("process.env.FRONTMCP_SERVERLESS = '1'");
    });

    it('should generate entry template with serverless-express', () => {
      const entry = lambdaAdapter.getEntryTemplate('./main.js');
      expect(entry).toContain('@codegenie/serverless-express');
      expect(entry).toContain('./main.js');
      expect(entry).toContain('getServerlessHandlerAsync');
      // Round-3: emits CJS exports, not ESM.
      expect(entry).toContain('exports.handler');
    });
  });

  describe('cloudflareAdapter', () => {
    it('uses ES Module format (Module Worker — required for nodejs_compat)', () => {
      // CommonJS `module.exports` is read as a Service Worker, where
      // nodejs_compat cannot externalize Node builtins and the build fails.
      expect(cloudflareAdapter.moduleFormat).toBe('esnext');
    });

    it('sets serverless + worker env flags in the setup template (imported first)', () => {
      const setup = cloudflareAdapter.getSetupTemplate?.();
      expect(setup).toContain("process.env.FRONTMCP_SERVERLESS = '1'");
      // FRONTMCP_WORKER selects the Web fetch handler; it MUST be set before the
      // @FrontMcp decorator evaluates, hence the dedicated setup module.
      expect(setup).toContain("process.env.FRONTMCP_WORKER = '1'");
    });

    it('generates an ES Module worker entry that imports setup first', () => {
      const entry = cloudflareAdapter.getEntryTemplate('./main.js');
      expect(entry).toContain("import './serverless-setup.js'");
      expect(entry).toContain("import './main.js'");
      expect(entry).toContain('getServerlessHandlerAsync');
      // Module Worker shape, not Service Worker.
      expect(entry).toContain('export default');
      expect(entry).not.toContain('module.exports');
    });

    it('invokes the handler Web-natively and ships no Node req/res shim', () => {
      const entry = cloudflareAdapter.getEntryTemplate('./main.js');
      // The handler is called with the Web Request — no Node req/res. ctx and
      // env ride along so waitUntil and bindings stay reachable (#536).
      expect(entry).toContain('handler(request, ctx, env)');
      // Guard against the old hand-rolled shim creeping back.
      expect(entry).not.toContain('statusCode');
      expect(entry).not.toContain('setHeader');
      expect(entry).not.toContain('app(req, res)');
    });

    it('bridges string bindings into process.env without clobbering existing values (#536)', () => {
      const entry = cloudflareAdapter.getEntryTemplate('./main.js');
      expect(entry).toContain('bridgeEnvToProcess(env)');
      // Only strings — KV/D1/R2 bindings are objects and stay on `env`.
      expect(entry).toContain("if (typeof value !== 'string') continue;");
      expect(entry).toContain('process.env[key] === undefined');
    });

    it('drops the process.env bridge when the worker opted out of process-env population', () => {
      const entry = cloudflareAdapter.getEntryTemplate('./main.js', {
        target: 'cloudflare',
        wrangler: { compatibilityFlags: ['nodejs_compat_do_not_populate_process_env'] },
      });
      // Bridging anyway would put the very bindings the operator excluded back
      // into process.env on the first request.
      expect(entry).not.toContain('bridgeEnvToProcess');
      expect(entry).not.toContain('process.env[key]');
      // The env argument is still forwarded, so bindings stay reachable.
      expect(entry).toContain('handler(request, ctx, env)');
    });

    it('keeps the bridge when the worker declares only unrelated compatibility flags', () => {
      const entry = cloudflareAdapter.getEntryTemplate('./main.js', {
        target: 'cloudflare',
        wrangler: { compatibilityFlags: ['streams_enable_constructors'] },
      });
      expect(entry).toContain('bridgeEnvToProcess(env)');
    });

    it('propagates transport.http.path as the server entryPath default (#539)', () => {
      const setup = cloudflareAdapter.getSetupTemplate?.({ transportHttpPath: '/mcp' });
      expect(setup).toContain('process.env.FRONTMCP_HTTP_ENTRY_PATH = "/mcp"');
    });

    it('omits the entryPath default when no transport path is configured', () => {
      const setup = cloudflareAdapter.getSetupTemplate?.({});
      expect(setup).not.toContain('FRONTMCP_HTTP_ENTRY_PATH');
    });

    it('should have getConfig method', () => {
      expect(cloudflareAdapter.getConfig).toBeDefined();
    });

    it('should generate wrangler.toml config', () => {
      const config = cloudflareAdapter.getConfig?.('/test');
      expect(config).toContain('name = "frontmcp-worker"');
      // #374: main now points at the path the build actually emits.
      expect(config).toContain('main = "dist/cloudflare/index.js"');
      expect(config).toContain('compatibility_date');
    });

    it('always emits the nodejs_compat flag (the worker imports @frontmcp/sdk → Node builtins)', () => {
      const config = cloudflareAdapter.getConfig?.('/test');
      // Without this the deployed Worker cannot boot — node:* builtins are
      // only available behind nodejs_compat.
      expect(config).toContain('"nodejs_compat"');
    });

    it('emits nodejs_compat_populate_process_env so vars and secrets reach process.env (#536)', () => {
      const config = cloudflareAdapter.getConfig?.('/test');
      expect(config).toContain('"nodejs_compat_populate_process_env"');
    });

    it('drops the populate flag when the user lists BOTH conflicting flags', () => {
      // wrangler deploy rejects a config carrying both, so the opt-out wins even
      // when the user asks for both themselves.
      const config = cloudflareAdapter.getConfig?.('/tmp', {
        target: 'cloudflare' as const,
        wrangler: {
          compatibilityFlags: ['nodejs_compat_populate_process_env', 'nodejs_compat_do_not_populate_process_env'],
        },
      });
      expect(config).toContain('"nodejs_compat_do_not_populate_process_env"');
      expect(config).not.toContain('"nodejs_compat_populate_process_env"');
    });

    it('respects an explicit opt-out rather than emitting two conflicting flags', () => {
      const config = cloudflareAdapter.getConfig?.('/tmp', {
        target: 'cloudflare' as const,
        wrangler: { compatibilityFlags: ['nodejs_compat_do_not_populate_process_env'] },
      });
      expect(config).toContain('"nodejs_compat_do_not_populate_process_env"');
      expect(config).not.toContain('"nodejs_compat_populate_process_env"');
    });

    // #710 — 2024-09-23 turns on nodejs_compat_v2, but Upstash needs 2024-11-11
    it('defaults compatibility_date to the first date Upstash runs on', () => {
      const config = cloudflareAdapter.getConfig?.('/test');
      expect(config).toContain('compatibility_date = "2024-11-11"');
    });

    it('merges user compatibilityFlags while always keeping nodejs_compat first', () => {
      const config = cloudflareAdapter.getConfig?.('/tmp', {
        target: 'cloudflare' as const,
        wrangler: { compatibilityFlags: ['my_custom_flag'] },
      });
      expect(config).toContain(
        'compatibility_flags = ["nodejs_compat", "my_custom_flag", "nodejs_compat_populate_process_env"]',
      );
    });

    it('dedupes nodejs_compat when the user also lists it explicitly', () => {
      const config = cloudflareAdapter.getConfig?.('/tmp', {
        target: 'cloudflare' as const,
        wrangler: { compatibilityFlags: ['nodejs_compat'] },
      });
      expect(config).toContain('compatibility_flags = ["nodejs_compat", "nodejs_compat_populate_process_env"]');
    });

    it('should have configFileName as wrangler.toml', () => {
      expect(cloudflareAdapter.configFileName).toBe('wrangler.toml');
    });
  });

  describe('vercelAdapter', () => {
    // #368 round-3 — switched from 'esnext' to 'commonjs'; see lambda comment.
    it('should have commonjs module format', () => {
      expect(vercelAdapter.moduleFormat).toBe('commonjs');
    });

    it('should require bundling', () => {
      expect(vercelAdapter.shouldBundle).toBe(true);
    });

    it('should have bundle output filename', () => {
      expect(vercelAdapter.bundleOutput).toBe('handler.cjs');
    });

    it('should generate setup template with FRONTMCP_SERVERLESS', () => {
      const setup = vercelAdapter.getSetupTemplate?.();
      expect(setup).toContain("process.env.FRONTMCP_SERVERLESS = '1'");
    });

    it('should generate entry template with handler function', () => {
      const entry = vercelAdapter.getEntryTemplate('./main.js');
      expect(entry).toContain('./main.js');
      expect(entry).toContain('getServerlessHandlerAsync');
      // Round-3: emits CJS module.exports = handler (with .default for compat).
      expect(entry).toContain('module.exports');
    });

    it('should have getConfig method', () => {
      expect(vercelAdapter.getConfig).toBeDefined();
    });

    it('should have configFileName', () => {
      expect(vercelAdapter.configFileName).toBe('vercel.json');
    });

    it('should have postBundle hook', () => {
      expect(vercelAdapter.postBundle).toBeDefined();
    });
  });

  describe('vercelAdapter vercel.json commands', () => {
    // `<pm> run build` runs the project's `build` script — `frontmcp build`, which
    // builds the config's deployments (e.g. node) and never the vercel target.
    let dir: string;

    beforeEach(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-vercel-'));
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it.each([
      ['package-lock.json', 'npx frontmcp build --target vercel', 'npm install'],
      ['yarn.lock', 'yarn frontmcp build --target vercel', 'yarn install'],
      ['pnpm-lock.yaml', 'pnpm exec frontmcp build --target vercel', 'pnpm install'],
      ['bun.lockb', 'bunx frontmcp build --target vercel', 'bun install'],
      ['bun.lock', 'bunx frontmcp build --target vercel', 'bun install'],
    ])('with %s builds the vercel target', async (lockfile, buildCommand, installCommand) => {
      await writeFile(path.join(dir, lockfile), '');

      expect(vercelAdapter.getConfig?.(dir)).toEqual({ version: 2, buildCommand, installCommand });
    });

    it('defaults to npm when there is no lockfile', () => {
      expect(vercelAdapter.getConfig?.(dir)).toEqual({
        version: 2,
        buildCommand: 'npx frontmcp build --target vercel',
        installCommand: 'npm install',
      });
    });

    it('buildVercelJson returns the same commands for a known package manager', () => {
      expect(buildVercelJson('pnpm')).toEqual({
        version: 2,
        buildCommand: 'pnpm exec frontmcp build --target vercel',
        installCommand: 'pnpm install',
      });
    });
  });

  describe('cloudflareAdapter validate (#375)', () => {
    it('throws when the user config declares unconditional sqlite storage', () => {
      expect(() => cloudflareAdapter.validate?.({ sqlite: { path: '~/db.sqlite' } })).toThrow(
        /sqlite storage is not supported on --target cloudflare/,
      );
    });

    it('throws when the user config declares unconditional redis (ioredis) storage', () => {
      expect(() => cloudflareAdapter.validate?.({ redis: { host: 'localhost' } })).toThrow(
        /redis.*not supported on --target cloudflare/,
      );
    });

    it('accepts redis with the HTTP-based upstash provider (#642)', () => {
      expect(() =>
        cloudflareAdapter.validate?.(
          { redis: { provider: 'upstash', url: 'https://kv.example.com', token: 't' } },
          { keysSeenInSource: ['redis'] },
        ),
      ).not.toThrow();
    });

    it('still rejects a redis value whose provider cannot be read statically (#642)', () => {
      expect(() => cloudflareAdapter.validate?.({}, { keysSeenInSource: ['redis'] })).toThrow(
        /redis.*not supported on --target cloudflare/,
      );
    });

    it('accepts a literal upstash redis in the source when the entry could not be evaluated (#680)', () => {
      expect(() =>
        cloudflareAdapter.validate?.(undefined, { keysSeenInSource: ['redis'], redisProviderInSource: 'upstash' }),
      ).not.toThrow();
    });

    it('does not suggest the config the user already wrote when the entry could not be evaluated (#680)', () => {
      let message = '';
      try {
        cloudflareAdapter.validate?.(undefined, { keysSeenInSource: ['redis'] });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('could not evaluate the entry');
      expect(message).not.toContain('Use `redis:');
    });

    it('refuses a literal TCP provider read from the source with the ioredis message', () => {
      expect(() =>
        cloudflareAdapter.validate?.(undefined, { keysSeenInSource: ['redis'], redisProviderInSource: 'redis' }),
      ).toThrow(/ioredis-style/);
    });

    it('trusts the evaluated config over the source literal', () => {
      expect(() =>
        cloudflareAdapter.validate?.(
          { redis: { provider: 'redis', host: 'h' } },
          { keysSeenInSource: ['redis'], redisProviderInSource: 'upstash' },
        ),
      ).toThrow(/ioredis-style/);
      // An evaluated config without `redis` (env-gated away) still ships the branch.
      expect(() =>
        cloudflareAdapter.validate?.({}, { keysSeenInSource: ['redis'], redisProviderInSource: 'upstash' }),
      ).toThrow(/ioredis-style/);
    });

    // #710 — a Worker on an earlier date builds cleanly, then fails its first storage call
    describe('upstash compatibility date', () => {
      const upstash = { redis: { provider: 'upstash' } };
      const pinned = (date: string) => `name = "w"\nmain = "dist/cloudflare/index.js"\ncompatibility_date = "${date}"\n`;

      it('warns when wrangler.toml pins a date earlier than 2024-11-11', () => {
        expect(
          cloudflareAdapter.validate?.(upstash, { keysSeenInSource: ['redis'], existingConfig: pinned('2024-09-23') }),
        ).toEqual([expect.stringContaining('needs compatibility_date 2024-11-11 or later on Workers')]);
      });

      it('reads the date frontmcp.config sets when wrangler.toml has none', () => {
        const deployment = { target: 'cloudflare' as const, wrangler: { compatibilityDate: '2024-10-01' } };
        expect(cloudflareAdapter.validate?.(upstash, { keysSeenInSource: ['redis'], deployment })).toHaveLength(1);
      });

      it('stays quiet on the default date, a later pinned date, or without upstash', () => {
        expect(cloudflareAdapter.validate?.(upstash, { keysSeenInSource: ['redis'] })).toEqual([]);
        expect(
          cloudflareAdapter.validate?.(upstash, { keysSeenInSource: ['redis'], existingConfig: pinned('2025-03-01') }),
        ).toEqual([]);
        expect(cloudflareAdapter.validate?.({}, { keysSeenInSource: [], existingConfig: pinned('2024-09-23') })).toEqual(
          [],
        );
      });
    });

    it.each([
      [{ redis: { provider: 'vercel-kv' } }, undefined],
      [undefined, { keysSeenInSource: ['redis'], redisProviderInSource: 'vercel-kv' }],
    ])('refuses the removed vercel-kv provider, naming BC2-052 (config %j, source %j)', (config, info) => {
      expect(() => cloudflareAdapter.validate?.(config, info)).toThrow(
        /redis\.provider 'vercel-kv' is removed \(BC2-052\).*redis: \{ provider: 'upstash' \}/,
      );
    });

    it('points at the upstash provider in the redis error (#642)', () => {
      expect(() => cloudflareAdapter.validate?.({ redis: { host: 'localhost' } })).toThrow(/provider: 'upstash'/);
    });

    it('passes when neither sqlite nor redis is declared', () => {
      expect(() => cloudflareAdapter.validate?.({})).not.toThrow();
    });

    it('passes when decoratorConfig is undefined (plain config / no decorator)', () => {
      expect(() => cloudflareAdapter.validate?.(undefined)).not.toThrow();
    });

    it('round-2: throws when source AST shows env-gated sqlite (#375 retest)', () => {
      // The runtime-evaluated config object resolves to {} when REDIS_HOST is unset,
      // but the bundled worker still ships the sqlite branch. The source-AST
      // scan picks up the key regardless of value evaluation.
      expect(() =>
        cloudflareAdapter.validate?.({}, { keysSeenInSource: ['sqlite'] }),
      ).toThrow(/sqlite storage is not supported on --target cloudflare/);
    });

    it('round-2: throws when source AST shows env-gated redis (#375 retest)', () => {
      expect(() =>
        cloudflareAdapter.validate?.({}, { keysSeenInSource: ['redis', 'http'] }),
      ).toThrow(/redis.*not supported on --target cloudflare/);
    });

    it('round-2: passes when keysSeenInSource has no sqlite/redis', () => {
      expect(() =>
        cloudflareAdapter.validate?.({}, { keysSeenInSource: ['http', 'cors', 'logger'] }),
      ).not.toThrow();
    });
  });

  describe('cloudflareAdapter optional peers (#768)', () => {
    it('imports each optional peer before the server module and registers it with the SDK', () => {
      const entry = cloudflareAdapter.getEntryTemplate('./main.js', undefined, {
        optionalPeers: ['@frontmcp/observability'],
      });
      const peerImport = entry.indexOf("import * as optionalPeer0 from '@frontmcp/observability';");
      expect(peerImport).toBeGreaterThan(entry.indexOf("import './serverless-setup.js';"));
      expect(peerImport).toBeLessThan(entry.indexOf("import './main.js';"));
      expect(entry).toContain("import { getServerlessHandlerAsync, registerOptionalModule } from '@frontmcp/sdk';");
      expect(entry).toContain("registerOptionalModule('@frontmcp/observability', optionalPeer0);");
    });

    it('leaves the entry unchanged when no optional peer is needed', () => {
      const entry = cloudflareAdapter.getEntryTemplate('./main.js');
      expect(entry).toContain("import { getServerlessHandlerAsync } from '@frontmcp/sdk';");
      expect(entry).not.toContain('registerOptionalModule');
    });
  });

  describe('cloudflareAdapter wrangler.toml (#374)', () => {
    it('opts in to alwaysWriteConfig so wrangler.toml stays in sync with the build output', () => {
      expect(cloudflareAdapter.alwaysWriteConfig).toBe(true);
    });

    it('emits wrangler.toml main pointing at dist/cloudflare/index.js', () => {
      const config = cloudflareAdapter.getConfig?.('/tmp');
      expect(typeof config).toBe('string');
      expect(config).toContain('main = "dist/cloudflare/index.js"');
    });

    it('points main at the --out-dir the build writes to (#768)', () => {
      expect(cloudflareAdapter.getConfig?.('/repo', undefined, '/repo/build/worker')).toContain(
        'main = "build/worker/index.js"',
      );
      const merged = cloudflareAdapter.mergeConfig?.(
        'name = "mine"\nmain = "dist/cloudflare/index.js"\n',
        '/repo',
        undefined,
        '/repo/build/worker',
      );
      expect(merged?.content).toContain('main = "build/worker/index.js"');
    });

    it('round-2: merges deployments[].wrangler.{name,compatibilityDate} into the rendered TOML', () => {
      const deployment = {
        target: 'cloudflare' as const,
        wrangler: { name: 'frontegg-bin', compatibilityDate: '2025-01-01' },
      };
      const config = cloudflareAdapter.getConfig?.('/tmp', deployment);
      expect(config).toContain('name = "frontegg-bin"');
      expect(config).toContain('compatibility_date = "2025-01-01"');
      expect(config).toContain('main = "dist/cloudflare/index.js"');
    });

    it('round-2: falls back to defaults when deployment.wrangler is partial', () => {
      const deployment = {
        target: 'cloudflare' as const,
        wrangler: { name: 'just-a-name' },
      };
      const config = cloudflareAdapter.getConfig?.('/tmp', deployment);
      expect(config).toContain('name = "just-a-name"');
      expect(config).toContain('compatibility_date = "2024-11-11"');
    });

    it('round-2: falls back to defaults when no deployment is supplied', () => {
      const config = cloudflareAdapter.getConfig?.('/tmp');
      expect(config).toContain('name = "frontmcp-worker"');
      expect(config).toContain('compatibility_date = "2024-11-11"');
    });
  });

  describe('vercelAdapter / lambdaAdapter CJS entries (#368 round-3)', () => {
    // Round 1: entries used `import` syntax with a sibling `{"type":"module"}`
    //          package.json — rspack treated it as strict ESM and rejected
    //          extensionless TS-emitted relative imports.
    // Round 2: added rspack `byDependency.fullySpecified: false` — partial
    //          relief but the user's retest still hit "Module not found" on
    //          extensionless imports plus new `await import('openai')` errors.
    // Round 3: switched both adapters to `commonjs` entries (mirrors the
    //          stable cloudflare adapter). No sibling type:module file is
    //          emitted, rspack is in CJS mode, fully-specified isn't enforced.
    it('vercel adapter declares commonjs (no sibling type:module package.json emitted)', () => {
      expect(vercelAdapter.moduleFormat).toBe('commonjs');
    });
    it('lambda adapter declares commonjs (no sibling type:module package.json emitted)', () => {
      expect(lambdaAdapter.moduleFormat).toBe('commonjs');
    });

    it('vercel entry uses CJS require()/module.exports (not import/export)', () => {
      const entry = vercelAdapter.getEntryTemplate('./main.js');
      expect(entry).toContain("require('./main.js')");
      expect(entry).toContain('module.exports');
      expect(entry).not.toMatch(/^\s*import\s/m);
      expect(entry).not.toMatch(/^\s*export\s/m);
    });

    it('lambda entry uses CJS require()/exports.handler (not import/export)', () => {
      const entry = lambdaAdapter.getEntryTemplate('./main.js');
      expect(entry).toContain("require('./main.js')");
      expect(entry).toContain('exports.handler');
      expect(entry).not.toMatch(/^\s*import\s/m);
      expect(entry).not.toMatch(/^\s*export\s/m);
    });

    it('round-2: lambda adapter validate hook fails when @codegenie/serverless-express is missing', () => {
      // The current cwd is the monorepo root; `@codegenie/serverless-express`
      // is not declared anywhere in this repo's package.json, so the walk
      // should fail and the hook should throw with an actionable message.
      // This test will need adjustment if the dep is later added — that's
      // intentional, since presence-check tests reflect the actual repo state.
      expect(() => lambdaAdapter.validate?.(undefined)).toThrow(/@codegenie\/serverless-express/);
    });
  });

  describe('distributedAdapter', () => {
    // #367: the build emits the HA bootstrap as serverless-setup.js (not
    // ha-setup.js). The entry must require the file the build actually writes
    // — otherwise `node dist/distributed/index.js` crashes immediately with
    // MODULE_NOT_FOUND.
    it('requires the file the build actually emits (serverless-setup.js)', () => {
      const entry = distributedAdapter.getEntryTemplate('./main.js');
      expect(entry).toContain("require('./serverless-setup.js')");
      expect(entry).not.toContain("require('./ha-setup.js')");
    });

    it('emits a setup template that sets FRONTMCP_DEPLOYMENT_MODE=distributed', () => {
      const setup = distributedAdapter.getSetupTemplate?.();
      expect(setup).toContain("process.env.FRONTMCP_DEPLOYMENT_MODE = 'distributed'");
    });

    it('carries the ha block of frontmcp.config to the pods (#680)', () => {
      const setup = distributedAdapter.getSetupTemplate?.({
        haEnv: { FRONTMCP_HA_HEARTBEAT_INTERVAL_MS: '5000', FRONTMCP_HA_KEY_PREFIX: 'app:ha:' },
      });
      expect(setup).toContain(
        'if (process.env.FRONTMCP_HA_HEARTBEAT_INTERVAL_MS === undefined) process.env.FRONTMCP_HA_HEARTBEAT_INTERVAL_MS = "5000";',
      );
      expect(setup).toContain('process.env.FRONTMCP_HA_KEY_PREFIX = "app:ha:"');
      expect(distributedAdapter.getSetupTemplate?.({})).not.toContain('FRONTMCP_HA_');
    });

    it('uses commonjs module format', () => {
      expect(distributedAdapter.moduleFormat).toBe('commonjs');
    });
  });

  describe('security headers from frontmcp.config (#646)', () => {
    const context = { securityHeadersEnv: { FRONTMCP_HSTS: 'max-age=1', FRONTMCP_FRAME_OPTIONS: 'off' } };

    it.each([
      ['cloudflare', cloudflareAdapter],
      ['lambda', lambdaAdapter],
      ['vercel', vercelAdapter],
      ['distributed', distributedAdapter],
    ] as const)('%s setup template fills in unset FRONTMCP_* header variables', (_name, adapter) => {
      const setup = adapter.getSetupTemplate?.(context) ?? '';
      expect(setup).toContain('if (process.env.FRONTMCP_HSTS === undefined) process.env.FRONTMCP_HSTS = "max-age=1";');
      expect(setup).toContain('FRONTMCP_FRAME_OPTIONS = "off"');
    });

    it('emits nothing extra without security header config', () => {
      expect(lambdaAdapter.getSetupTemplate?.({})).not.toContain('FRONTMCP_HSTS');
      expect(vercelAdapter.getSetupTemplate?.()).not.toContain('FRONTMCP_HSTS');
    });
  });

  describe('transport.http.path reaches every built server (#642)', () => {
    it.each([
      ['vercel', vercelAdapter],
      ['lambda', lambdaAdapter],
      ['distributed', distributedAdapter],
      ['cloudflare', cloudflareAdapter],
    ])('%s setup file sets the configured entry path before the decorator runs', (_name, adapter) => {
      const setup = adapter.getSetupTemplate?.({ transportHttpPath: '/mcp' });
      expect(setup).toContain('process.env.FRONTMCP_HTTP_ENTRY_PATH = "/mcp"');
    });

    it.each([
      ['vercel', vercelAdapter],
      ['lambda', lambdaAdapter],
      ['distributed', distributedAdapter],
    ])('%s setup file leaves the path alone when none is configured', (_name, adapter) => {
      expect(adapter.getSetupTemplate?.()).not.toContain('FRONTMCP_HTTP_ENTRY_PATH');
      expect(adapter.getSetupTemplate?.({})).not.toContain('FRONTMCP_HTTP_ENTRY_PATH');
    });

    it('escapes the configured path as a JS string literal', () => {
      const setup = vercelAdapter.getSetupTemplate?.({ transportHttpPath: '/a"b' });
      expect(setup).toContain('process.env.FRONTMCP_HTTP_ENTRY_PATH = "/a\\"b"');
    });
  });
});
