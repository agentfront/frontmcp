// file: libs/cli/src/commands/build/adapters/__tests__/cloudflare-storage.spec.ts
// deployments[].storage: the KV namespace, D1 database and Durable Object of the Cloudflare stores (#1632).

import * as path from 'path';

import type { DeploymentTarget } from '../../../../config/frontmcp-config.types';
import { frontmcpConfigSchema } from '../../../../config/frontmcp-config.schema';
import { cloudflareAdapter } from '../cloudflare';

const repoRoot = path.resolve(__dirname, '../../../../../../..');
const withAllStores = {
  target: 'cloudflare',
  storage: { kv: { id: 'kv-id' }, d1: { databaseId: 'db-id' }, durableObject: {} },
} as DeploymentTarget;
const withKvOnly = { target: 'cloudflare', storage: { kv: { binding: 'DESK_KV' } } } as DeploymentTarget;

describe('cloudflare entry with Cloudflare stores', () => {
  it('serves through @frontmcp/edge and exports the store Durable Object class', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', withAllStores);

    expect(entry).toContain("import { createDecoratedWorker } from '@frontmcp/edge';");
    expect(entry).toContain('const worker = createDecoratedWorker({ bridgeEnv: bridgeEnvToProcess });');
    expect(entry).toContain('export const FrontMcpStore = worker.StorageDurableObject;');
    expect(entry).not.toMatch(/^(false|undefined)/m);
  });

  it('serves a Worker with only a KV namespace through @frontmcp/edge too, which records its env first', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', withKvOnly);

    expect(entry).toContain('createDecoratedWorker(');
    expect(entry).not.toContain('StorageDurableObject');
  });
});

describe('cloudflare wrangler.toml with Cloudflare stores', () => {
  it('writes the KV namespace, the D1 database and the Durable Object with its migration', () => {
    const config = cloudflareAdapter.getConfig?.('/project', withAllStores, '/project/dist/cloudflare') as string;

    expect(config).toContain('[[durable_objects.bindings]]\nname = "FRONTMCP_STORE"\nclass_name = "FrontMcpStore"\n');
    expect(config).toContain('[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["FrontMcpStore"]\n');
    expect(config).toContain('[[kv_namespaces]]\nbinding = "FRONTMCP_KV"\nid = "kv-id"\n');
    expect(config).toContain(
      '[[d1_databases]]\nbinding = "FRONTMCP_DB"\ndatabase_name = "frontmcp"\ndatabase_id = "db-id"\n',
    );
  });

  it('leaves out an id it was not given, so wrangler creates the resource', () => {
    const config = cloudflareAdapter.getConfig?.('/project', withKvOnly, '/project/dist/cloudflare') as string;

    expect(config.endsWith('[[kv_namespaces]]\nbinding = "DESK_KV"\n')).toBe(true);
  });

  it('keeps a binding the user declared, and a rebuild changes nothing', () => {
    const declared =
      'name = "desk"\nmain = "dist/cloudflare/index.js"\n\n[[kv_namespaces]]\nbinding = "FRONTMCP_KV"\nid = "mine"\n';
    const merged = cloudflareAdapter.mergeConfig?.(declared, '/project', withAllStores, '/project/dist/cloudflare');
    const content = merged?.content as string;

    expect(content).toContain('[[kv_namespaces]]\nbinding = "FRONTMCP_KV"\nid = "mine"\n');
    expect(content).not.toContain('id = "kv-id"');
    expect(content.match(/\[\[d1_databases\]\]/g)).toHaveLength(1);
    expect(cloudflareAdapter.mergeConfig?.(content, '/project', withAllStores, '/project/dist/cloudflare')?.content).toBe(
      content,
    );
  });

  it('refuses a wrangler.toml that declares kv_namespaces inline', () => {
    expect(() =>
      cloudflareAdapter.mergeConfig?.(
        'name = "desk"\nkv_namespaces = [{ binding = "OTHER", id = "x" }]\n',
        '/project',
        withKvOnly,
        '/project/dist/cloudflare',
      ),
    ).toThrow('declares `kv_namespaces` as an inline value. Declare it yourself as [[kv_namespaces]] binding = "DESK_KV"');
  });
});

describe('cloudflare validate with Cloudflare stores', () => {
  it('takes tasks on a D1 or Durable Object store', () => {
    for (const type of ['cloudflare-d1', 'cloudflare-durable-object']) {
      expect(
        cloudflareAdapter.validate?.(
          { tasks: { enabled: true, storage: { type } } },
          { keysSeenInSource: [], deployment: { ...withAllStores, runs: {} } as DeploymentTarget, cwd: repoRoot },
        ),
      ).toEqual([]);
    }
  });

  it('refuses tasks on KV, which has no compare-and-set', () => {
    expect(() =>
      cloudflareAdapter.validate?.(
        { tasks: { enabled: true, storage: { type: 'cloudflare-kv' } } },
        { keysSeenInSource: [], deployment: withAllStores, cwd: repoRoot },
      ),
    ).toThrow(
      /can't keep tasks: KV is eventually consistent and has no compare-and-set\. Set `tasks.storage: \{ type: 'cloudflare-d1' \}`/,
    );
  });

  it('refuses enabled tasks with no shared store, and says what to do instead', () => {
    expect(() =>
      cloudflareAdapter.validate?.({ tasks: { enabled: true } }, { keysSeenInSource: [], cwd: repoRoot }),
    ).toThrow(/no store that the isolates of a Worker share\. Set `tasks.storage[^]*Add `runs: \{\}`/);
  });

  it('asks for @frontmcp/edge when it is not installed', () => {
    expect(() =>
      cloudflareAdapter.validate?.({}, { keysSeenInSource: [], deployment: withKvOnly, cwd: '/nowhere' }),
    ).toThrow('deployments[].storage use @frontmcp/edge');
  });
});

describe('frontmcp.config deployments[].storage', () => {
  it('takes the three resources and refuses an unknown key or a binding that is not an identifier', () => {
    const parse = (storage: unknown) =>
      frontmcpConfigSchema.safeParse({ name: 'desk', deployments: [{ target: 'cloudflare', storage }] }).success;

    expect(parse({ kv: { binding: 'KV', id: 'x' }, d1: { databaseName: 'desk' }, durableObject: { className: 'S' } })).toBe(
      true,
    );
    expect(parse({ r2: {} })).toBe(false);
    expect(parse({ kv: { binding: 'not valid' } })).toBe(false);
  });
});
