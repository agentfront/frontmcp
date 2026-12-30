/**
 * E2E: `events/stream` on a Cloudflare Worker with `notifications`. The streams are open in two isolates of workerd, and
 * an event published in either of them reaches each stream over the hub, after the checks of its own reader.
 */
import { resolve } from 'node:path';

import { rm } from '@frontmcp/utils';

import { NotificationsWorker, SessionlessClient, type Told } from './helpers/notifications-worker';
import { bundleRunsWorker, pause } from './helpers/runs-worker';

let bundleDir: string;
let worker: NotificationsWorker;

beforeAll(async () => {
  bundleDir = await bundleRunsWorker(resolve(__dirname, '../fixture-notifications'));
}, 230_000);

afterAll(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

beforeEach(async () => {
  worker = await NotificationsWorker.start(bundleDir);
}, 60_000);

afterEach(() => worker.dispose());

const has = (method: string) => (told: Told[]) =>
  told.some((message) => message.method === `notifications/events/${method}`);
const cursorOf = ({ params }: Told) => params['cursor'] as string;

it('carries an event to the streams of every isolate, each for its own reader, in the order of publishing', async () => {
  const [reader, elsewhere] = [new SessionlessClient(worker), new SessionlessClient(worker, 'other-desk-key')];
  await reader.streamOrders('isolate-1');
  await elsewhere.streamOrders('isolate-2');
  await Promise.all([reader.until(has('active')), elsewhere.until(has('active'))]);

  await reader.callTool('isolate-2', 'place_order', { orderId: 'o-1' });
  await reader.callTool('isolate-1', 'place_order', { orderId: 'o-2', forMe: true });
  await reader.callTool('isolate-2', 'place_order', { orderId: 'o-3' });
  await Promise.all([reader, elsewhere].map((client) => client.until(() => client.orders().includes('o-3'))));

  expect(reader.orders()).toEqual(['o-1', 'o-2', 'o-3']);
  expect(elsewhere.orders()).toEqual(['o-1', 'o-3']);
}, 60_000);

it('ends the stream of a reader who lost access while it was open, on whichever isolate that happened', async () => {
  const [former, reader] = [new SessionlessClient(worker), new SessionlessClient(worker, 'other-desk-key')];
  await former.streamOrders('isolate-1');
  await reader.streamOrders('isolate-1');
  await Promise.all([former.until(has('active')), reader.until(has('active'))]);

  await former.callTool('isolate-2', 'stop_reading');
  await former.until(has('terminated'));
  await reader.callTool('isolate-2', 'place_order', { orderId: 'o-1' });
  await reader.until(has('event'));

  expect(former.orders()).toEqual([]);
  expect((await former.streamOrders('isolate-2'))?.message).toBeDefined();
}, 60_000);

it('holds the limit of one caller over all isolates, until one of its clients left', async () => {
  const [first, second, third] = [1, 2, 3].map(() => new SessionlessClient(worker));
  await first.streamOrders('isolate-1');
  await second.streamOrders('isolate-2');
  await Promise.all([first.until(has('active')), second.until(has('active'))]);

  expect(await third.streamOrders('isolate-1')).toMatchObject({ code: expect.any(Number) });
  expect(await new SessionlessClient(worker, 'other-desk-key').streamOrders('isolate-1')).toBeUndefined();

  await first.leave();
  let refusal = await third.streamOrders('isolate-2');
  for (let attempt = 0; refusal && attempt < 50; attempt++) {
    await pause(100);
    refusal = await third.streamOrders('isolate-2');
  }
  expect(refusal).toBeUndefined();
}, 60_000);

it('says that something may be missing to a client that comes back after its isolate ended', async () => {
  const reader = new SessionlessClient(worker);
  await reader.streamOrders('isolate-1');
  await reader.callTool('isolate-2', 'place_order', { orderId: 'o-1' });
  await reader.until(has('event'));
  const cursor = cursorOf(reader.told.filter(({ method }) => method.endsWith('/event'))[0]);

  await worker.restart();
  await reader.callTool('isolate-2', 'place_order', { orderId: 'missed' });
  const again = new SessionlessClient(worker);
  await again.streamOrders('isolate-1', cursor);
  const [active] = await again.until(has('active'));
  await reader.callTool('isolate-2', 'place_order', { orderId: 'o-2' });
  await again.until(has('event'));

  expect(active.params).toMatchObject({ truncated: true });
  expect(again.orders()).toEqual(['o-2']);
}, 60_000);
