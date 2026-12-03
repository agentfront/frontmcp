// file: libs/cli/src/commands/build/adapters/__tests__/cloudflare-unchanged-output.spec.ts
// Without deployments[].sessions, the build writes exactly what 1.15.0 wrote (#1620).

import * as fs from 'fs';
import * as path from 'path';

import type { DeploymentTarget } from '../../../../config/frontmcp-config.types';
import { cloudflareAdapter } from '../cloudflare';

const fixturesDir = path.join(__dirname, '__fixtures__', 'cloudflare-1.15.0');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, `${name}.txt`), 'utf8');

const optedOutOfProcessEnv = {
  target: 'cloudflare',
  wrangler: { compatibilityFlags: ['nodejs_compat_do_not_populate_process_env'] },
} as DeploymentTarget;
const namedWorker = {
  target: 'cloudflare',
  wrangler: { name: 'desk-worker', compatibilityDate: '2025-01-01' },
} as DeploymentTarget;

describe('cloudflare build output without the new options', () => {
  it('writes the 1.15.0 index.js', () => {
    expect(cloudflareAdapter.getEntryTemplate('./main.js')).toBe(fixture('index.default.js'));
  });

  it('writes the 1.15.0 index.js for a worker that opts out of process.env and bundles an optional peer', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', optedOutOfProcessEnv, {
      optionalPeers: ['@frontmcp/observability'],
    });
    expect(entry).toBe(fixture('index.opt-out-with-peer.js'));
  });

  it('writes the 1.15.0 wrangler.toml for a new project', () => {
    expect(cloudflareAdapter.getConfig?.('/project', namedWorker, '/project/dist/cloudflare')).toBe(
      fixture('wrangler.new.toml'),
    );
  });

  it('merges an existing wrangler.toml as 1.15.0 did, Durable Objects and migrations included', () => {
    const merged = cloudflareAdapter.mergeConfig?.(
      fixture('existing.wrangler.toml'),
      '/project',
      namedWorker,
      '/project/dist/cloudflare',
    );
    expect(merged?.content).toBe(fixture('wrangler.merged.toml'));
  });
});
