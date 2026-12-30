/**
 * E2E: `frontmcp build --target cloudflare` with `deployments[].runs` and `clock`, served by workerd as two isolates.
 */
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

import { readFile, rm, writeFile } from '@frontmcp/utils';

import { bundleRunsWorker, pause, RunsWorker } from './helpers/runs-worker';

const FRONTMCP_BIN = resolve(__dirname, '../../../../libs/cli/dist/src/core/cli.js');
const FIXTURE_DIR = resolve(__dirname, '../fixture-runs-build');
const WRANGLER_TOML = join(FIXTURE_DIR, 'wrangler.toml');

let bundleDir: string;
let builtWranglerToml: string;
let worker: RunsWorker;

beforeAll(async () => {
  const committedWranglerToml = await readFile(WRANGLER_TOML, 'utf8');
  try {
    execFileSync('node', [FRONTMCP_BIN, 'build', '--target', 'cloudflare'], {
      cwd: FIXTURE_DIR,
      env: { ...process.env, FRONTMCP_LOG_LEVEL: 'error' },
      stdio: 'pipe',
    });
    builtWranglerToml = await readFile(WRANGLER_TOML, 'utf8');
    bundleDir = await bundleRunsWorker(FIXTURE_DIR);
  } finally {
    await writeFile(WRANGLER_TOML, committedWranglerToml);
  }
  worker = await RunsWorker.start(bundleDir, 'cloudflare-d1', 'index.js');
}, 230_000);

afterAll(async () => {
  await worker?.dispose();
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

it('writes the class of the runs, its binding, its migration and the CPU limit', () => {
  expect(builtWranglerToml).toContain('name = "FRONTMCP_RUNS"\nclass_name = "FrontMcpRun"');
  expect(builtWranglerToml).toMatch(/new_sqlite_classes = \[.*"FrontMcpRun".*\]/);
  expect(builtWranglerToml).toContain('[limits]\ncpu_ms = 60000');
  expect(builtWranglerToml).toContain('[triggers]\ncrons = ["* * * * *"]');
});

it('goes on with the shared work that a tick of the clock began, after the tick ended', async () => {
  const warmed = async () => (await worker.callTool('catalogs_warmed', {}))?.structuredContent;
  expect(await warmed()).toEqual({ count: 0 });

  expect(await worker.tick()).toBe('ok');
  await pause(4_000);

  expect(await warmed()).toEqual({ count: 1 });
}, 30_000);

it('runs a task and a job of the decorated server as their caller', async () => {
  const taskId = await worker.startTask('stamp', {});
  const runId = await worker.startRun('report', {});

  const task = await worker.settledTask(taskId, { isolate: 'isolate-2' });
  const run = await worker.endedRun(runId, { isolate: 'isolate-2' });

  const user = expect.stringMatching(/^static:/);
  expect(task).toMatchObject({ status: 'completed', result: { structuredContent: { user } } });
  expect(run).toMatchObject({ state: 'completed', result: { user } });
}, 60_000);
