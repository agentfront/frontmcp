/**
 * RememberPlugin in a page with no file system and no REMEMBER_SECRET, behind a `process` stand-in like the frontmcp.dev
 * Playground's (`NODE_ENV=development`, no `versions.node`) or with no `process`, as in a Web Worker: it encrypts with a
 * random secret held in memory, without trying `.frontmcp/remember-secret.json`, and warns once, naming REMEMBER_SECRET.
 *
 * Needs the packages built: `nx run-many -t build -p sdk plugin-remember`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { mkdtemp, rm } from '@frontmcp/utils';

import { bundleEntriesWithSharedChunks, fixtureDir } from './helpers/browser-bundle';

interface Run {
  result?: { structuredContent?: unknown };
  error?: string;
  warnings: string[];
}

describe.each([
  ["the Playground's process stand-in", 'playground'],
  ['no process', 'none'],
])('RememberPlugin in a page without a file system, with %s', (_name, processStandIn) => {
  let outDir: string;
  let run: Run;

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), 'frontmcp-browser-remember-'));
    await bundleEntriesWithSharedChunks({ remember: resolve(fixtureDir, 'remember-and-recall.ts') }, outDir);
    run = JSON.parse(
      execFileSync(
        process.execPath,
        [resolve(__dirname, 'helpers/remember-without-file-system.mjs'), join(outDir, 'remember.mjs'), processStandIn],
        { cwd: outDir, encoding: 'utf8', timeout: 60_000 },
      ),
    ) as Run;
  });

  afterAll(async () => {
    await rm(outDir, { recursive: true, force: true });
  });

  it('remembers a value and recalls it', () => {
    expect(run.error).toBeUndefined();
    expect(run.result?.structuredContent).toEqual({ value: 'teal' });
  });

  it('warns once that the secret is in memory, naming REMEMBER_SECRET, and writes no secret file', () => {
    const secretWarnings = run.warnings.filter((warning) => warning.includes('REMEMBER_SECRET'));
    expect(secretWarnings).toHaveLength(1);
    expect(secretWarnings[0]).toContain('no file system');
    expect(existsSync(join(outDir, '.frontmcp'))).toBe(false);
  });
});
