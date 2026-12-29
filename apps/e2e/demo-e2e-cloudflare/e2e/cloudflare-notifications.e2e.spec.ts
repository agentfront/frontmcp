/**
 * E2E: a background task on a Cloudflare Worker tells its client what happens. The task runs in one Durable Object, the
 * session's stream is open in another one, and the client reaches both through two isolates of workerd.
 */
import { resolve } from 'node:path';

import { rm } from '@frontmcp/utils';

import { NotificationsWorker, SessionClient } from './helpers/notifications-worker';
import { bundleRunsWorker } from './helpers/runs-worker';

let bundleDir: string;
let worker: NotificationsWorker;

beforeAll(async () => {
  bundleDir = await bundleRunsWorker(resolve(__dirname, '../fixture-notifications'));
  worker = await NotificationsWorker.start(bundleDir);
}, 230_000);

afterAll(async () => {
  await worker?.dispose();
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

it('tells the client the progress, the log lines and the end of its task, and nobody else', async () => {
  const [client, other] = [await SessionClient.open(worker), await SessionClient.open(worker, 'other-desk-key')];
  await Promise.all([client.listen('isolate-2'), other.listen()]);

  const taskId = await client.startTask('export', { ms: 1_500 });
  const told = await client.untilTold(4);

  expect(told).toEqual([
    expect.objectContaining({
      method: 'notifications/tasks/status',
      params: expect.objectContaining({ taskId, status: 'working' }),
    }),
    expect.objectContaining({
      method: 'notifications/progress',
      params: expect.objectContaining({ progressToken: 'p-1', progress: 1, total: 2, message: 'half' }),
    }),
    expect.objectContaining({
      method: 'notifications/message',
      params: expect.objectContaining({ level: 'info', data: { message: 'the first half is written' } }),
    }),
    expect.objectContaining({
      method: 'notifications/tasks/status',
      params: expect.objectContaining({ taskId, status: 'completed' }),
    }),
  ]);
  expect(other.told).toEqual([]);
}, 60_000);

it('goes on after a restart, once the client opened its stream again', async () => {
  const client = await SessionClient.open(worker);
  await client.listen();
  const endedByRestart = await client.startTask('export', { ms: 60_000 });
  await client.untilTold(3);

  await worker.restart();
  await client.listen('isolate-2');
  const { result } = await client.request('tasks/get', { taskId: endedByRestart });
  const taskId = await client.startTask('export', { ms: 0 });
  const told = await client.untilTold(7);

  expect(result).toMatchObject({ status: 'failed' });
  expect(told.slice(3).map(({ method }) => method)).toEqual([
    'notifications/tasks/status',
    'notifications/progress',
    'notifications/message',
    'notifications/tasks/status',
  ]);
  expect(told[6].params).toMatchObject({ taskId, status: 'completed' });
}, 90_000);
