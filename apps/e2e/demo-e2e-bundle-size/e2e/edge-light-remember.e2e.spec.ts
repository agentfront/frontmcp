/**
 * A production server in a bundle for Vercel's edge runtime, whose conditions are `edge-light` and `browser`: it gets the
 * browser build of @frontmcp/utils and has a process.env, where Remember reads its secret.
 *
 * Needs the packages built: `nx run-many -t build -p sdk plugin-remember`.
 */
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { mkdtemp, rm } from '@frontmcp/utils';

import { bundleEntriesWithSharedChunks, fixtureDir } from './helpers/browser-bundle';

describe('RememberPlugin on the edge-light build', () => {
  let outDir: string;

  beforeAll(async () => {
    outDir = await mkdtemp(join(tmpdir(), 'frontmcp-edge-light-'));
    const options = { nodeRequire: true, conditions: ['edge-light', 'browser'] };
    await bundleEntriesWithSharedChunks({ server: resolve(fixtureDir, 'edge-light-server.ts') }, outDir, options);
  }, 60_000);

  afterAll(async () => {
    await rm(outDir, { recursive: true, force: true });
  });

  function rememberWith(env: Record<string, string>): { status: number; body: string; aboutSecret: string[] } {
    const runner = resolve(__dirname, 'helpers/serve-on-edge-light.mjs');
    const output = execFileSync(process.execPath, [runner, join(outDir, 'server.mjs'), 'remember-colour'], {
      cwd: outDir,
      encoding: 'utf8',
      env: { NODE_ENV: 'production', ...env },
      timeout: 60_000,
    });
    const { status, body, warnings } = JSON.parse(output) as { status: number; body: string; warnings: string[] };
    return { status, body, aboutSecret: warnings.filter((warning) => warning.includes('REMEMBER_SECRET')) };
  }

  it.each(['REMEMBER_SECRET', 'MCP_MEMORY_SECRET', 'MCP_SESSION_SECRET'])('encrypts with %s', (name) => {
    const { status, body, aboutSecret } = rememberWith({ [name]: 'a-made-up-secret-of-more-than-32-bytes' });

    expect([status, aboutSecret]).toEqual([200, []]);
    expect(body).toContain('teal');
  });

  it('says when the secret is empty, and keeps the memory with one of its own', () => {
    const { status, body, aboutSecret } = rememberWith({ REMEMBER_SECRET: '' });

    expect([status, aboutSecret.length]).toEqual([200, 1]);
    expect(body).toContain('teal');
  });
});
