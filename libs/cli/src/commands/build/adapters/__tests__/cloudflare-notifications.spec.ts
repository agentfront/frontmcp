// file: libs/cli/src/commands/build/adapters/__tests__/cloudflare-notifications.spec.ts
// deployments[].notifications: the Durable Object that tells open streams what happens in other places.

import * as path from 'node:path';

import { frontmcpConfigSchema } from '../../../../config/frontmcp-config.schema';
import type { DeploymentTarget } from '../../../../config/frontmcp-config.types';
import { cloudflareAdapter } from '../cloudflare';

const withSessions = { target: 'cloudflare', sessions: {} } as DeploymentTarget;
const withNotifications = { target: 'cloudflare', sessions: {}, runs: {}, notifications: {} } as DeploymentTarget;

const repoRoot = path.resolve(__dirname, '../../../../../../..');

const configOf = (deployment: DeploymentTarget): string =>
  cloudflareAdapter.getConfig?.('/project', deployment, '/project/dist/cloudflare') as string;

describe('deployments[].notifications in frontmcp.config', () => {
  const parse = (notifications: unknown, target = 'cloudflare') =>
    frontmcpConfigSchema.safeParse({ name: 'desk', deployments: [{ target, notifications }] }).success;

  it('takes the names of the binding and the class, on a Worker alone', () => {
    expect(parse({})).toBe(true);
    expect(parse({ binding: 'DESK_HUB', className: 'DeskHub' })).toBe(true);
    expect(parse({ className: 'default' })).toBe(false);
    expect(parse({ everyMs: 100 })).toBe(false);
    expect(parse(true)).toBe(false);
    expect(parse({}, 'node')).toBe(false);
  });
});

describe('cloudflare entry with notifications', () => {
  it('hands the binding to the Worker and exports the class of the hub', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', withNotifications);

    expect(entry).toContain("runs: { binding: 'FRONTMCP_RUNS' }, notifications: { binding: 'FRONTMCP_HUB' }, ");
    expect(entry).toContain('export const FrontMcpHub = worker.HubDurableObject;');
  });

  it('takes the names the config gives', () => {
    const notifications = { binding: 'DESK_HUB', className: 'DeskHub' };
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', {
      target: 'cloudflare',
      notifications,
    } as DeploymentTarget);

    expect(entry).toContain("createDecoratedWorker({ notifications: { binding: 'DESK_HUB' }, ");
    expect(entry).toContain('export const DeskHub = worker.HubDurableObject;');
  });

  it('has neither without them', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', withSessions);

    expect(entry).not.toMatch(/notifications|HubDurableObject/);
  });
});

describe('the names of a Worker with notifications', () => {
  const validate = (options: object) =>
    cloudflareAdapter.validate?.(
      {},
      { keysSeenInSource: [], deployment: { target: 'cloudflare', ...options } as DeploymentTarget, cwd: repoRoot },
    );

  it.each([
    [{ sessions: { className: 'FrontMcpHub' }, notifications: {} }, 'sessions', 'notifications', 'FrontMcpHub'],
    [{ runs: {}, notifications: { className: 'FrontMcpRun' } }, 'runs', 'notifications', 'FrontMcpRun'],
    [
      { sessions: { className: 'Desk' }, storage: { durableObject: { className: 'Desk' } } },
      'sessions',
      'storage.durableObject',
      'Desk',
    ],
  ])('refuses %j before it writes a file, and names both options', (options, first, second, className) => {
    expect(() => validate(options)).toThrow(
      `deployments[].${first} and deployments[].${second} name one class, "${className}"`,
    );
  });

  it.each([
    [{ sessions: { binding: 'FRONTMCP_HUB' }, notifications: {} }, 'sessions', 'notifications', 'FRONTMCP_HUB'],
    [
      { notifications: {}, storage: { kv: { id: 'kv-id', binding: 'FRONTMCP_HUB' } } },
      'notifications',
      'storage.kv',
      'FRONTMCP_HUB',
    ],
    [
      { storage: { kv: { id: 'kv-id', binding: 'DESK' }, d1: { databaseId: 'd1-id', binding: 'DESK' } } },
      'storage.kv',
      'storage.d1',
      'DESK',
    ],
  ])('refuses one binding name for two in %j', (options, first, second, binding) => {
    expect(() => validate(options)).toThrow(
      `deployments[].${first} and deployments[].${second} name one binding, "${binding}"`,
    );
  });

  it('takes a name of its own for each class', () => {
    expect(validate({ sessions: { className: 'DeskHub' }, runs: {}, notifications: {}, authStore: {} })).toEqual([
      expect.stringContaining('the auth store stays empty'),
    ]);
  });
});

describe('cloudflare wrangler.toml with notifications', () => {
  it('writes the binding and the migration that creates the class', () => {
    const config = configOf(withNotifications);

    expect(config).toContain('[[durable_objects.bindings]]\nname = "FRONTMCP_HUB"\nclass_name = "FrontMcpHub"\n');
    expect(config).toMatch(/new_sqlite_classes = \[[^\]]*"FrontMcpHub"/);
    expect(configOf(withSessions)).not.toContain('FrontMcpHub');
  });

  it('adds both to the file of a Worker that is deployed already, and leaves its migrations as they are', () => {
    const deployed = configOf(withSessions);
    const merged = cloudflareAdapter.mergeConfig?.(deployed, '/project', withNotifications, '/project/dist/cloudflare');

    expect(merged?.content).toContain('name = "FRONTMCP_HUB"\nclass_name = "FrontMcpHub"\n');
    expect(merged?.content).toContain('tag = "v1"\nnew_sqlite_classes = ["FrontMcpSession"]\n');
    expect(merged?.content).toMatch(/tag = "v2"\nnew_sqlite_classes = \[[^\]]*"FrontMcpHub"/);
  });
});
