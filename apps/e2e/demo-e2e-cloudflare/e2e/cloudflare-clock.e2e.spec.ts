/**
 * E2E: `clock` on a Worker. Its Cron Trigger starts what no request starts: a duty, a scheduled workflow, which runs in a
 * Durable Object, and the end of a job run whose isolate stopped. Two isolates of one bundle run in workerd on the same store, and the platform may call either.
 */
import { rm } from '@frontmcp/utils';

import { bundleClockWorker, ClockWorker, type ClockStoreType } from './helpers/clock-worker';

/** A run counts as stopped this long after its isolate's last sign. */
const STOPPED_AFTER_MS = 31_000;

const TEN_SECONDS_MS = 10_000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits until a moment after the next time of the digest's schedule. */
const nextDigestTime = () => wait(TEN_SECONDS_MS - (Date.now() % TEN_SECONDS_MS) + 500);

let bundleDir: string;

beforeAll(async () => {
  bundleDir = await bundleClockWorker();
}, 170_000);

afterAll(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

describe.each<ClockStoreType>(['cloudflare-d1', 'cloudflare-durable-object'])('a clock on %s', (type) => {
  let worker: ClockWorker;

  beforeAll(async () => {
    worker = await ClockWorker.start(bundleDir, type);
  }, 60_000);

  afterAll(async () => {
    await worker?.dispose();
  });

  it('is started by no request, whatever its path and headers', async () => {
    const paths = ['/', '/scheduled', '/__scheduled?cron=*+*+*+*+*', '/clock', '/tick', '/mcp/scheduled'];
    for (const path of paths) {
      for (const method of ['GET', 'POST']) {
        const { status } = await worker.request(path, { method, headers: { 'cf-cron': '* * * * *' } });
        expect({ path, method, isServed: status < 400 }).toEqual({ path, method, isServed: false });
      }
    }

    expect(await worker.callTool('work_done')).toEqual({ duty: 0, cleanups: 0, digests: 0, archiveDigests: 0 });
  });

  it('runs a duty once when both isolates are called at once, and not again after a restart', async () => {
    const outcomes = await Promise.all([worker.tick('isolate-1'), worker.tick('isolate-2')]);
    expect(outcomes).toEqual(['ok', 'ok']);
    expect(await worker.callTool('work_done')).toMatchObject({ duty: 1 });

    await worker.restart();

    expect(await worker.tick('isolate-2')).toBe('ok');
    expect(await worker.callTool('work_done')).toMatchObject({ duty: 1 });
  });

  it('starts one run for each time of a schedule in each app, which goes on in its Durable Object after the call', async () => {
    const digests = async () => {
      const { digests: desk, archiveDigests: archive } = await worker.callTool('work_done');
      return { desk, archive };
    };
    // Whatever time passed in the tests before is taken now
    await worker.tick('isolate-1');
    await wait(1_500);
    const before = await digests();

    await nextDigestTime();
    const outcomes = await Promise.all([worker.tick('isolate-1'), worker.tick('isolate-2')]);
    await wait(2_000);

    const after = { desk: before.desk + 1, archive: before.archive + 1 };
    expect(outcomes).toEqual(['ok', 'ok']);
    expect(await digests()).toEqual(after);
    await worker.restart();
    expect(await digests()).toEqual(after);
  }, 60_000);

  it('ends a job run whose isolate stopped, with its cleanup, though nobody asks for it', async () => {
    const running = worker.callTool('execute_job', { name: 'transcode', input: { ms: 60_000 } });
    running.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await worker.restart();

    await worker.tick('isolate-1');
    expect(await worker.callTool('work_done')).toMatchObject({ cleanups: 0 });
    await new Promise((resolve) => setTimeout(resolve, STOPPED_AFTER_MS));
    await Promise.all([worker.tick('isolate-1'), worker.tick('isolate-2')]);

    expect(await worker.callTool('work_done')).toMatchObject({ cleanups: 1 });
  }, 90_000);
});
