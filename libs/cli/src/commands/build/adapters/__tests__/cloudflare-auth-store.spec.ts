// file: libs/cli/src/commands/build/adapters/__tests__/cloudflare-auth-store.spec.ts
// deployments[].authStore: local and remote auth state in a Durable Object every isolate reaches (#1620).

import * as path from 'path';

import type { DeploymentTarget } from '../../../../config/frontmcp-config.types';
import { cloudflareAdapter } from '../cloudflare';

const repoRoot = path.resolve(__dirname, '../../../../../../..');
const withAuthStore = { target: 'cloudflare', authStore: {} } as DeploymentTarget;
const withBoth = {
  target: 'cloudflare',
  sessions: {},
  authStore: { binding: 'DESK_AUTH', className: 'DeskAuthStore' },
} as DeploymentTarget;

describe('cloudflare entry with the auth store', () => {
  it('serves through @frontmcp/edge without sessions and exports the auth store class', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', withAuthStore);

    expect(entry).toContain(
      "const worker = createDecoratedWorker({ authStore: { binding: 'FRONTMCP_AUTH_STORE' }, bridgeEnv: bridgeEnvToProcess });",
    );
    expect(entry).toContain('export const FrontMcpAuthStore = worker.AuthStoreDurableObject;');
    expect(entry).not.toContain('SessionDurableObject');
  });

  it('exports both classes when sessions are on too', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', withBoth);

    expect(entry).toContain(
      "createDecoratedWorker({ sessions: { binding: 'FRONTMCP_SESSIONS' }, authStore: { binding: 'DESK_AUTH' }, bridgeEnv: bridgeEnvToProcess });",
    );
    expect(entry).toContain(
      'export const FrontMcpSession = worker.SessionDurableObject;\nexport const DeskAuthStore = worker.AuthStoreDurableObject;\n',
    );
  });
});

describe('cloudflare wrangler.toml with the auth store', () => {
  it('writes both bindings and one migration that creates both classes', () => {
    const config = cloudflareAdapter.getConfig?.('/project', withBoth, '/project/dist/cloudflare') as string;

    expect(config).toContain('[[durable_objects.bindings]]\nname = "FRONTMCP_SESSIONS"\nclass_name = "FrontMcpSession"\n');
    expect(config).toContain('[[durable_objects.bindings]]\nname = "DESK_AUTH"\nclass_name = "DeskAuthStore"\n');
    expect(config).toContain('[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["FrontMcpSession", "DeskAuthStore"]\n');
  });

  it('adds the auth store in a new migration to a Worker whose sessions are already migrated', () => {
    const sessionsOnly = cloudflareAdapter.getConfig?.(
      '/project',
      { target: 'cloudflare', sessions: {} } as DeploymentTarget,
      '/project/dist/cloudflare',
    ) as string;

    const merged = cloudflareAdapter.mergeConfig?.(sessionsOnly, '/project', withBoth, '/project/dist/cloudflare');

    expect(merged?.content.startsWith(sessionsOnly)).toBe(true);
    expect(merged?.content.slice(sessionsOnly.length)).toBe(
      '\n[[durable_objects.bindings]]\nname = "DESK_AUTH"\nclass_name = "DeskAuthStore"\n\n' +
        '[[migrations]]\ntag = "v2"\nnew_sqlite_classes = ["DeskAuthStore"]\n',
    );
  });
});

describe('cloudflare validate with the auth store', () => {
  it.each(['local', 'remote'])('passes quietly for %s auth', (mode) => {
    const warnings = cloudflareAdapter.validate?.(
      { auth: { mode } },
      { keysSeenInSource: [], deployment: withAuthStore, cwd: repoRoot },
    );
    expect(warnings).toEqual([]);
  });

  it('warns that an auth mode keeping no state leaves the auth store empty', () => {
    const warnings = cloudflareAdapter.validate?.(
      { auth: { mode: 'transparent' } },
      { keysSeenInSource: [], deployment: withAuthStore, cwd: repoRoot },
    );
    expect(warnings).toEqual([expect.stringContaining('@FrontMcp auth mode is "transparent", which keeps none')]);
  });
});

describe('cloudflare validate without a shared auth store (#1622)', () => {
  const withoutAuthStore = { target: 'cloudflare' } as DeploymentTarget;

  it.each(['local', 'remote'])('warns that %s auth splits its sign-ins per isolate', (mode) => {
    const warnings = cloudflareAdapter.validate?.(
      { auth: { mode } },
      { keysSeenInSource: [], deployment: withoutAuthStore, cwd: repoRoot },
    );

    expect(warnings).toEqual([
      expect.stringContaining(
        `@FrontMcp auth mode "${mode}" keeps pending sign-ins, codes and refresh tokens in each isolate's memory`,
      ),
    ]);
    expect(warnings?.[0]).toContain('Set deployments[].authStore: {} in frontmcp.config, or auth.tokenStorage');
  });

  it('says nothing when auth.tokenStorage names a shared store', () => {
    const warnings = cloudflareAdapter.validate?.(
      { auth: { mode: 'local', tokenStorage: { adapter: {} } } },
      { keysSeenInSource: [], deployment: withoutAuthStore, cwd: repoRoot },
    );
    expect(warnings).toEqual([]);
  });

  it('says nothing for an auth mode that keeps no state', () => {
    const warnings = cloudflareAdapter.validate?.(
      { auth: { mode: 'public' } },
      { keysSeenInSource: [], deployment: withoutAuthStore, cwd: repoRoot },
    );
    expect(warnings).toEqual([]);
  });
});
