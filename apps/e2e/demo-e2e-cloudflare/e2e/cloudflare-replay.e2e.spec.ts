/**
 * E2E: DPoP proofs, signed requests and uploads at a Worker that names a store in `idempotency.store`.
 *
 * Two isolates of one bundle run in workerd on one D1 database or Durable Object. Each proof, request and upload is
 * accepted once, whichever isolates get it, at the same moment or after both were stopped and started again.
 */
import { rm } from '@frontmcp/utils';

import {
  bundleReplayWorker,
  ISOLATES,
  ReplayWorker,
  type PreparedRequest,
  type ReplayStoreType,
} from './helpers/replay-worker';

const ROUNDS = 10;

let bundleDir: string;

beforeAll(async () => {
  bundleDir = await bundleReplayWorker();
}, 170_000);

afterAll(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true });
});

describe.each<ReplayStoreType>(['cloudflare-d1', 'cloudflare-durable-object'])('two isolates on %s', (type) => {
  let worker: ReplayWorker;

  beforeAll(async () => {
    worker = await ReplayWorker.start(bundleDir, type);
  }, 60_000);

  afterAll(async () => {
    await worker?.dispose();
  });

  it.each<[string, number, (round: number) => Promise<PreparedRequest>]>([
    ['a DPoP proof', 200, () => worker.toolCall()],
    ['a signed request', 202, async (round) => worker.signedPublish(`order-${round}`)],
  ])('accept %s once in every round of requests sent to both at the same moment', async (_what, accepted, prepare) => {
    for (let round = 1; round <= ROUNDS; round++) {
      const request = await prepare(round);

      const answers = await Promise.all([...ISOLATES, ...ISOLATES].map((isolate) => worker.send(request, isolate)));

      expect({ round, statuses: answers.map(({ status }) => status).sort() }).toEqual({
        round,
        statuses: [accepted, 401, 401, 401],
      });
    }
  });

  it('run a tool once in every round of upload retries sent to both at the same moment', async () => {
    for (let round = 1; round <= ROUNDS; round++) {
      const retries = await worker.uploadRetries(4);

      const answers = await Promise.all(
        retries.map((retry, index) => worker.send(retry, ISOLATES[index % ISOLATES.length])),
      );

      const bodies = answers.map(({ body }) => body);
      expect({ round, paid: bodies.filter((body) => body.includes('"paid":true')).length }).toEqual({ round, paid: 1 });
      expect(bodies.filter((body) => body.includes('requestState was already used'))).toHaveLength(3);
    }
  });

  it('refuse a used proof, signed request and upload retry after both are stopped and started again', async () => {
    const call = await worker.toolCall();
    const publish = worker.signedPublish('order-restart');
    const [retry, ...laterRetries] = await worker.uploadRetries(3);
    const served = await worker.send(call, 'isolate-1');
    expect(served.body).toContain('"sub":"ada"');
    expect((await worker.send(publish, 'isolate-1')).status).toBe(202);
    expect((await worker.send(retry, 'isolate-1')).body).toContain('"paid":true');

    await worker.restart();

    for (const isolate of ISOLATES) {
      expect((await worker.send(call, isolate)).status).toBe(401);
      expect((await worker.send(publish, isolate)).status).toBe(401);
      expect((await worker.send(await worker.toolCall(), isolate)).status).toBe(200);
    }
    for (const [index, laterRetry] of laterRetries.entries()) {
      expect((await worker.send(laterRetry, ISOLATES[index])).body).toContain('requestState was already used');
    }
  }, 60_000);
});
