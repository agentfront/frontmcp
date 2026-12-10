// A bundler builds the cron schedule without croner installed, and holds croner when it is (#1948).
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { build } from 'esbuild';

const CRON_SCHEDULE = path.join(__dirname, '..', 'cron-schedule.ts');

/** Bundles the module at `entry` as wrangler would, every import but croner left out. */
async function bundle(entry: string): Promise<string> {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    plugins: [
      {
        name: 'only-croner',
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /.*/ }, (args) =>
            args.kind === 'entry-point' || args.path === 'croner' ? undefined : { path: args.path, external: true },
          );
        },
      },
    ],
    logLevel: 'silent',
  });
  return result.outputFiles[0].text;
}

describe('a bundle of the cron schedule', () => {
  it('builds without croner installed, leaving its import to fail when a cron schedule loads', async () => {
    // The OS temp directory has no node_modules above it, so croner does not resolve there
    const dir = mkdtempSync(path.join(tmpdir(), 'frontmcp-cron-bundle-'));
    try {
      const entry = path.join(dir, 'cron-schedule.ts');
      copyFileSync(CRON_SCHEDULE, entry);
      expect(await bundle(entry)).toContain('import("croner")');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('holds croner when it is installed', async () => {
    const output = await bundle(CRON_SCHEDULE);
    expect(output).not.toContain('import("croner")');
    expect(output).toContain('CronPattern');
  });
});
