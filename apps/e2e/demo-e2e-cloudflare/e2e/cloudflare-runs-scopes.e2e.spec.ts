/** E2E in workerd: the background runs of an app with a scope of its own, and a task store that only one isolate has. */
import { rm } from '@frontmcp/utils';

import { bundleRunsWorker, RunsWorker } from './helpers/runs-worker';

let bundleDir: string;
let worker: RunsWorker | undefined;

beforeAll(async () => {
  bundleDir = await bundleRunsWorker('fixture-runs-scopes');
}, 170_000);

afterEach(() => worker?.dispose());

afterAll(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

it.each([
  ['desk', '/mcp'],
  ['archive', '/mcp/archive'],
])('runs a task of the app %s in the scope that started it', async (app, path) => {
  worker = await RunsWorker.start(bundleDir, 'cloudflare-d1');

  const taskId = await worker.startTask('export', {}, { path });

  expect(await worker.settledTask(taskId, { path, isolate: 'isolate-2' })).toMatchObject({
    status: 'completed',
    result: { structuredContent: { app } },
  });
});

it('does not start with tasks.storage of type auto, which finds no store that the object shares', async () => {
  worker = await RunsWorker.start(bundleDir, 'auto');

  expect(await worker.rpc('tools/list', {})).toMatchObject({
    error: 'server_misconfigured',
    code: 'BACKGROUND_RUNS_UNAVAILABLE',
  });
});
