/**
 * E2E: the open streams of a Cloudflare Worker hear of what happens in other places. Background tasks and sessions have
 * Durable Objects of their own, requests without a session run in two isolates of workerd, and a hub joins them all.
 */
import { resolve } from 'node:path';

import { rm } from '@frontmcp/utils';

import { NotificationsWorker, SessionClient, SessionlessClient } from './helpers/notifications-worker';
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

it('tells every stream that follows a resource when it changes, on whichever isolate, and after a restart', async () => {
  const [subscribed, other] = [await SessionClient.open(worker), await SessionClient.open(worker)];
  await subscribed.request('resources/subscribe', { uri: 'desk://board' });
  const updated = expect.objectContaining({
    method: 'notifications/resources/updated',
    params: expect.objectContaining({ uri: 'desk://board' }),
  });
  const openStreams = async () => {
    const sessionless = new SessionlessClient(worker);
    await Promise.all([subscribed.listen(), other.listen('isolate-2'), sessionless.listen('isolate-1')]);
    return sessionless;
  };

  const sessionless = await openStreams();
  await sessionless.callTool('isolate-2', 'rename_board');
  expect(await subscribed.untilTold(1)).toEqual([updated]);
  expect((await sessionless.untilTold(2))[1]).toEqual(updated);

  await worker.restart();
  const sessionlessAgain = await openStreams();
  await other.request('tools/call', { name: 'rename_board', arguments: {} });
  expect(await subscribed.untilTold(2)).toEqual([updated, updated]);
  expect((await sessionlessAgain.untilTold(2))[1]).toEqual(updated);
  expect(other.told).toEqual([]);
}, 90_000);

it.each(['2024-09-23', '2026-06-01'])(
  'counts a Cron run as done while the hub takes long over changes, waits for them once, and loses none (%s)',
  async (compatibilityDate) => {
    const slowWorker = await NotificationsWorker.start(bundleDir, compatibilityDate);
    try {
      const client = new SessionlessClient(slowWorker);
      await client.listen('isolate-1', 'desk://archive');
      await client.callTool('isolate-2', 'sort_archive');

      expect(await slowWorker.tick('isolate-2')).toBe('ok');
      const startedAt = Date.now();
      expect(await slowWorker.tick('isolate-2')).toBe('ok');
      expect(Date.now() - startedAt).toBeLessThan(2_500);

      const updated = expect.objectContaining({
        method: 'notifications/resources/updated',
        params: expect.objectContaining({ uri: 'desk://archive' }),
      });
      expect((await client.untilTold(3)).slice(1)).toEqual([updated, updated]);
    } finally {
      await slowWorker.dispose();
    }
  },
  90_000,
);
