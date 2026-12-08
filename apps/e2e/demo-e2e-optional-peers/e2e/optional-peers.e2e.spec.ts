// croner and vectoriadb are optional peers of @frontmcp/sdk (#1646): a server without them fails where it needs one,
// naming the package to install.
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';

const fixtureDir = path.join(__dirname, '..', 'fixture');

function run(fixture: string, hiddenPackages: string[], env: Record<string, string> = {}): string {
  const result = spawnSync(
    process.execPath,
    ['--import', path.join(fixtureDir, 'hide-packages.mjs'), path.join(fixtureDir, fixture)],
    {
      encoding: 'utf8',
      env: { ...process.env, FRONTMCP_HIDDEN_PACKAGES: hiddenPackages.join(','), ...env },
      timeout: 30_000,
    },
  );
  return result.stdout;
}

describe('optional peers of @frontmcp/sdk', () => {
  it('runs a cron duty with croner installed', () => {
    expect(run('cron-duty.cjs', [])).toContain('started');
  });

  it('names croner when a cron duty starts without it', () => {
    expect(run('cron-duty.cjs', ['croner'])).toContain(
      'A cron schedule needs the croner package: install it with npm i croner',
    );
  });

  it('searches skills with vectoriadb installed', () => {
    expect(run('skill-search.cjs', [])).toContain('found: deploy-app');
  });

  it('names vectoriadb when a client searches skills without it', () => {
    expect(run('skill-search.cjs', ['vectoriadb'])).toContain(
      'refused: MCP error -32603: Skill search needs the vectoriadb package: install it with npm i vectoriadb',
    );
  });
});

describe('a production server started with only the Vercel KV variables (BC2-052)', () => {
  const production = { NODE_ENV: 'production', KV_REST_API_URL: 'https://kv.example.invalid', KV_REST_API_TOKEN: 't' };

  it('refuses to keep the approvals its 1.x store held in process memory', () => {
    expect(run('vercel-kv-variables.cjs', [], production)).toContain(
      'failed: VercelKvRemovedError: Detecting Vercel KV from KV_REST_API_URL and KV_REST_API_TOKEN is removed (BC2-052)',
    );
  });

  it('starts without them', () => {
    expect(
      run('vercel-kv-variables.cjs', [], { NODE_ENV: 'production', KV_REST_API_URL: '', KV_REST_API_TOKEN: '' }),
    ).toBe('started\n');
  });
});
