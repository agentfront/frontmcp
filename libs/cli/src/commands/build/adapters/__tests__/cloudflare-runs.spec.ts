// file: libs/cli/src/commands/build/adapters/__tests__/cloudflare-runs.spec.ts
// deployments[].runs: background tasks in Durable Objects, one for each run.

import * as path from 'path';

import type { DeploymentTarget } from '../../../../config/frontmcp-config.types';
import { cloudflareAdapter } from '../cloudflare';
import { addCpuLimit } from '../wrangler-cpu-limit';

const repoRoot = path.resolve(__dirname, '../../../../../../..');
const withRuns = { target: 'cloudflare', runs: {}, storage: { durableObject: {} } } as DeploymentTarget;
const tasksOnTheStore = { enabled: true, storage: { type: 'cloudflare-durable-object' } };

const configOf = (deployment: object): string =>
  cloudflareAdapter.getConfig?.('/project', deployment as DeploymentTarget, '/project/dist/cloudflare') as string;

const validate = (tasks: object, deployment: DeploymentTarget) =>
  cloudflareAdapter.validate?.({ tasks }, { keysSeenInSource: [], deployment, cwd: repoRoot });

describe('cloudflare entry with background runs', () => {
  it('hands the binding to the Worker and exports the class of the runs', () => {
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', withRuns);

    expect(entry).toContain(
      "const worker = createDecoratedWorker({ runs: { binding: 'FRONTMCP_RUNS' }, bridgeEnv: bridgeEnvToProcess });",
    );
    expect(entry).toContain('export const FrontMcpRun = worker.RunDurableObject;');
  });

  it('takes the names the config gives', () => {
    const named = { target: 'cloudflare', runs: { binding: 'DESK_RUNS', className: 'DeskRun' } } as DeploymentTarget;
    const entry = cloudflareAdapter.getEntryTemplate('./main.js', named);

    expect(entry).toContain("runs: { binding: 'DESK_RUNS' }");
    expect(entry).toContain('export const DeskRun = worker.RunDurableObject;');
  });
});

describe('cloudflare wrangler.toml with background runs', () => {
  it('writes the binding and the migration that creates the class', () => {
    const config = configOf(withRuns);

    expect(config).toContain('[[durable_objects.bindings]]\nname = "FRONTMCP_RUNS"\nclass_name = "FrontMcpRun"\n');
    expect(config).toContain('new_sqlite_classes = ["FrontMcpRun", "FrontMcpStore"]\n');
    expect(config).not.toContain('[limits]');
  });

  it('writes the CPU limit the config sets, once', () => {
    const deployment = { target: 'cloudflare', runs: { cpuMs: 300000 } } as DeploymentTarget;
    const config = configOf(deployment);

    expect(config.endsWith('\n\n[limits]\ncpu_ms = 300000\n')).toBe(true);
    const rebuilt = cloudflareAdapter.mergeConfig?.(config, '/project', deployment, '/project/dist/cloudflare');
    expect(rebuilt?.content).toBe(config);
  });

  it.each(['[limits]\ncpu_ms = 60000\n', 'limits = { cpu_ms = 60000 }\n', 'limits.cpu_ms = 60000\n'])(
    'leaves the limits a wrangler.toml declares: %j',
    (declared) => {
      expect(addCpuLimit(declared, 300000)).toBe(declared);
    },
  );
});

describe('cloudflare validate of background tasks', () => {
  it('takes tasks with a shared store and runs', () => {
    expect(validate(tasksOnTheStore, withRuns)).toEqual([]);
  });

  it.each([
    ['tasks.enabled: true', tasksOnTheStore],
    ['tasks.strict: true with a shared store', { ...tasksOnTheStore, enabled: undefined, strict: true }],
  ])('refuses tasks that nothing runs, and names what to add: %s', (_, tasks) => {
    const withoutRuns = { target: 'cloudflare', storage: { durableObject: {} } } as DeploymentTarget;

    expect(() => validate(tasks, withoutRuns)).toThrow(
      /nothing runs them.*Add `runs: \{\}` to the cloudflare entry.*MCP_SESSION_SECRET/,
    );
  });

  it('takes tasks.strict: true where the server starts without tasks', () => {
    const withoutRuns = { target: 'cloudflare' } as DeploymentTarget;

    expect(validate({ strict: true }, withoutRuns)).toEqual([]);
    expect(validate({ ...tasksOnTheStore, enabled: false, strict: true }, withoutRuns)).toEqual([]);
  });

  it('refuses runs without a store that the isolates share', () => {
    expect(() => validate({ enabled: true }, withRuns)).toThrow(/no store that the isolates of a Worker share/);
  });
});
