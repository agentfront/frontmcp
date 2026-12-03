// file: libs/cli/src/commands/build/adapters/__tests__/cloudflare-sessions.spec.ts
// deployments[].sessions: Durable Object sessions for `frontmcp build --target cloudflare` (#1620).

import * as os from 'os';
import * as path from 'path';

import { mkdtemp, rm } from '@frontmcp/utils';

import type { DeploymentTarget } from '../../../../config/frontmcp-config.types';
import { cloudflareAdapter } from '../cloudflare';

const repoRoot = path.resolve(__dirname, '../../../../../../..');
const withSessions = { target: 'cloudflare', sessions: {} } as DeploymentTarget;
const withNamedSessions = {
  target: 'cloudflare',
  sessions: { binding: 'DESK_SESSIONS', className: 'DeskSession' },
} as DeploymentTarget;

describe('cloudflare entry with sessions', () => {
  it('serves through @frontmcp/edge and exports the session Durable Object class', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', withSessions);

    expect(entry).toContain("import './serverless-setup.js';\nimport './main.js';\n");
    expect(entry).toContain("import { createDecoratedWorker } from '@frontmcp/edge';");
    expect(entry).toContain(
      "const worker = createDecoratedWorker({ sessions: { binding: 'FRONTMCP_SESSIONS' }, bridgeEnv: bridgeEnvToProcess });",
    );
    expect(entry).toContain('export const FrontMcpSession = worker.SessionDurableObject;');
    expect(entry).toContain('    bridgeEnvToProcess(env);\n    return worker.fetch(request, env, ctx);');
    expect(entry).not.toContain('getServerlessHandlerAsync');
  });

  it('uses the configured binding and class name', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', withNamedSessions);

    expect(entry).toContain("sessions: { binding: 'DESK_SESSIONS' }");
    expect(entry).toContain('export const DeskSession = worker.SessionDurableObject;');
  });

  it('keeps process.env empty for a worker that opts out of it', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', {
      target: 'cloudflare',
      sessions: {},
      wrangler: { compatibilityFlags: ['nodejs_compat_do_not_populate_process_env'] },
    } as DeploymentTarget);

    expect(entry).not.toContain('function bridgeEnvToProcess');
    expect(entry).toContain("createDecoratedWorker({ sessions: { binding: 'FRONTMCP_SESSIONS' } });");
  });

  it('still registers optional peers with the SDK', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', withSessions, {
      optionalPeers: ['@frontmcp/observability'],
    });

    expect(entry).toContain("import * as optionalPeer0 from '@frontmcp/observability';");
    expect(entry).toContain("import { registerOptionalModule } from '@frontmcp/sdk';");
    expect(entry).toContain("registerOptionalModule('@frontmcp/observability', optionalPeer0);");
  });
});

describe('cloudflare wrangler.toml with sessions', () => {
  it('writes the binding and migration into a new wrangler.toml', () => {
    const config = cloudflareAdapter.getConfig?.('/project', withNamedSessions, '/project/dist/cloudflare') as string;

    expect(config).toContain('main = "dist/cloudflare/index.js"');
    expect(config).toContain('[[durable_objects.bindings]]\nname = "DESK_SESSIONS"\nclass_name = "DeskSession"\n');
    expect(config).toContain('[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["DeskSession"]\n');
  });

  it("keeps the user's sections exactly and appends the binding after them", () => {
    const existing = [
      'name = "desk"',
      'main = "dist/cloudflare/index.js"',
      'compatibility_date = "2025-01-01"',
      'compatibility_flags = ["nodejs_compat", "nodejs_compat_populate_process_env"]',
      '',
      '[vars]',
      'NODE_ENV = "production"',
      '',
      '[[kv_namespaces]]',
      'binding = "DESK_KV"',
      'id = "desk-kv"',
      '',
    ].join('\n');

    const merged = cloudflareAdapter.mergeConfig?.(existing, '/project', withSessions, '/project/dist/cloudflare');

    expect(merged?.content.startsWith(existing)).toBe(true);
    expect(merged?.content.slice(existing.length)).toBe(
      '\n[[durable_objects.bindings]]\nname = "FRONTMCP_SESSIONS"\nclass_name = "FrontMcpSession"\n\n' +
        '[[migrations]]\ntag = "v1"\nnew_sqlite_classes = ["FrontMcpSession"]\n',
    );
    const rebuilt = cloudflareAdapter.mergeConfig?.(
      merged?.content ?? '',
      '/project',
      withSessions,
      '/project/dist/cloudflare',
    );
    expect(rebuilt?.content).toBe(merged?.content);
  });
});

describe('cloudflare validate with sessions', () => {
  let projectWithoutEdge: string;

  beforeAll(async () => {
    projectWithoutEdge = await mkdtemp(path.join(os.tmpdir(), 'cf-sessions-'));
  });

  afterAll(async () => {
    await rm(projectWithoutEdge, { recursive: true, force: true });
  });

  it('passes when @frontmcp/edge is installed and the binding can be written', () => {
    expect(() =>
      cloudflareAdapter.validate?.({}, { keysSeenInSource: [], deployment: withSessions, cwd: repoRoot }),
    ).not.toThrow();
  });

  it('fails the build when @frontmcp/edge is not installed', () => {
    expect(() =>
      cloudflareAdapter.validate?.({}, { keysSeenInSource: [], deployment: withSessions, cwd: projectWithoutEdge }),
    ).toThrow(/@frontmcp\/edge is not installed\. Install it: npm install @frontmcp\/edge/);
  });

  it('fails the build when wrangler.toml binds the name to another class', () => {
    const existingConfig = 'name = "desk"\n\n[[durable_objects.bindings]]\nname = "FRONTMCP_SESSIONS"\nclass_name = "Other"\n';
    expect(() =>
      cloudflareAdapter.validate?.(
        {},
        { keysSeenInSource: [], deployment: withSessions, cwd: repoRoot, existingConfig },
      ),
    ).toThrow(/cannot write the Durable Object binding into wrangler\.toml/);
  });

  it('does not look for @frontmcp/edge without sessions', () => {
    expect(() =>
      cloudflareAdapter.validate?.(
        {},
        { keysSeenInSource: [], deployment: { target: 'cloudflare' } as DeploymentTarget, cwd: projectWithoutEdge },
      ),
    ).not.toThrow();
  });
});
