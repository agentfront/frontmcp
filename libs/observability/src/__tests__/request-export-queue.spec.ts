/**
 * The export of what a Worker's request records: in the request that recorded it, after its last record, and with a
 * limit for what waits while the collector does not answer.
 */
import { RequestExportQueue, type RequestExportQueueOptions, type SendResult } from '../otlp';

interface TestRequest {
  name: string;
  keptAlive: Array<Promise<unknown>>;
}

const takeAll = async (records: string[]): Promise<SendResult> => ({ done: records.length });
const takeNone = async (): Promise<SendResult> => ({ done: 0, retryAfterMs: 0 });

const QUIET_MS = 100;
const RETRY_PAUSE_MS = 5_000;

describe('RequestExportQueue', () => {
  let running: TestRequest | undefined;
  let exports: Array<{ request: string | undefined; records: string[] }>;
  let answer: (records: string[]) => Promise<SendResult>;
  let consoleErrSpy: jest.SpyInstance;

  const requestNamed = (name: string): TestRequest => ({ name, keptAlive: [] });

  function queueWith(options: Partial<RequestExportQueueOptions> = {}): RequestExportQueue {
    return new RequestExportQueue({
      name: 'OtlpSink',
      request: { current: () => running, keepAlive: (work) => running?.keptAlive.push(work) },
      send: (records) => {
        exports.push({ request: running?.name, records });
        return answer(records);
      },
      maxRecords: 100,
      batchSize: 50,
      maxWaitMs: 5_000,
      ...options,
    });
  }

  function recordIn(request: TestRequest | undefined, queue: RequestExportQueue, ...records: string[]): void {
    running = request;
    records.forEach((record) => queue.add(record));
    running = undefined;
  }

  beforeEach(() => {
    jest.useFakeTimers();
    running = undefined;
    exports = [];
    answer = takeAll;
    consoleErrSpy = jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(() => {
    consoleErrSpy.mockRestore();
    jest.useRealTimers();
  });

  it('sends the records of a request in one export, once it records nothing more', async () => {
    const queue = queueWith();
    const request = requestNamed('a');

    recordIn(request, queue, '1');
    await jest.advanceTimersByTimeAsync(QUIET_MS - 1);
    recordIn(request, queue, '2');
    await jest.advanceTimersByTimeAsync(QUIET_MS - 1);
    expect(exports).toEqual([]);
    await jest.advanceTimersByTimeAsync(QUIET_MS);

    expect(exports.map(({ records }) => records)).toEqual([['1', '2']]);
    expect(request.keptAlive).toHaveLength(1);
    await expect(Promise.all(request.keptAlive)).resolves.toBeDefined();
  });

  it('keeps the request alive until the collector has answered', async () => {
    let answerNow: (result: SendResult) => void = () => undefined;
    answer = () => new Promise((resolve) => (answerNow = resolve));
    const request = requestNamed('a');
    let isOver = false;

    recordIn(request, queueWith(), '1');
    void request.keptAlive[0].then(() => (isOver = true));
    await jest.advanceTimersByTimeAsync(QUIET_MS);
    expect([exports.length, isOver]).toEqual([1, false]);

    answerNow({ done: 1 });
    await jest.advanceTimersByTimeAsync(0);
    expect(isOver).toBe(true);
  });

  it('sends what a request records after its export in another one', async () => {
    const queue = queueWith();
    const request = requestNamed('a');

    recordIn(request, queue, '1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);
    recordIn(request, queue, '2');
    await jest.advanceTimersByTimeAsync(QUIET_MS);

    expect(exports.map(({ records }) => records)).toEqual([['1'], ['2']]);
    expect(request.keptAlive).toHaveLength(2);
  });

  it.each([
    ['a full batch', { batchSize: 3 }, 100],
    ['the longest wait', { maxWaitMs: 300 }, 300],
  ])('sends the records of a request that keeps recording after %s', async (_limit, options, sentAfter) => {
    const queue = queueWith(options);
    const request = requestNamed('a');

    for (let elapsed = 0; elapsed < sentAfter; elapsed += 25) {
      recordIn(request, queue, String(elapsed));
      await jest.advanceTimersByTimeAsync(25);
    }

    expect(exports).toHaveLength(1);
  });

  it('leaves the records of a running request to that request', async () => {
    const queue = queueWith();
    const [a, b] = [requestNamed('a'), requestNamed('b')];

    recordIn(a, queue, 'a1');
    await jest.advanceTimersByTimeAsync(QUIET_MS / 2);
    recordIn(b, queue, 'b1');
    await jest.advanceTimersByTimeAsync(QUIET_MS / 2);
    expect(exports.map(({ records }) => records)).toEqual([['a1']]);
    await jest.advanceTimersByTimeAsync(QUIET_MS / 2);

    expect(exports.map(({ records }) => records)).toEqual([['a1'], ['b1']]);
    expect([a.keptAlive.length, b.keptAlive.length]).toEqual([1, 1]);
  });

  it('sends what was recorded outside a request with the next one', async () => {
    const queue = queueWith();

    recordIn(undefined, queue, 'startup');
    await jest.advanceTimersByTimeAsync(RETRY_PAUSE_MS);
    expect(exports).toEqual([]);
    recordIn(requestNamed('a'), queue, 'a1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);

    expect(exports.map(({ records }) => records)).toEqual([['startup', 'a1']]);
  });

  it('sends records the collector is to get again with a later request, after a pause', async () => {
    const queue = queueWith();
    answer = takeNone;
    recordIn(requestNamed('a'), queue, 'a1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);
    answer = takeAll;

    recordIn(requestNamed('b'), queue, 'b1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);
    expect(exports).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(RETRY_PAUSE_MS);
    recordIn(requestNamed('c'), queue, 'c1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);

    expect(exports.map(({ records }) => records)).toEqual([['a1'], ['a1', 'b1', 'c1']]);
  });

  it('waits as long as the collector asks, before a later request sends the records again', async () => {
    const queue = queueWith();
    answer = async () => ({ done: 0, retryAfterMs: 30_000 });
    recordIn(requestNamed('a'), queue, 'a1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);
    answer = takeAll;

    await jest.advanceTimersByTimeAsync(29_000);
    recordIn(requestNamed('b'), queue, 'b1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);
    expect(exports).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1_000);
    recordIn(requestNamed('c'), queue, 'c1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);

    expect(exports.map(({ records }) => records)).toEqual([['a1'], ['a1', 'b1', 'c1']]);
  });

  it('waits for the longest of the waits that overlapping exports are asked for', async () => {
    const queue = queueWith();
    const answers: Array<(result: SendResult) => void> = [];
    answer = () => new Promise((resolve) => answers.push(resolve));
    recordIn(requestNamed('a'), queue, 'a1');
    recordIn(requestNamed('b'), queue, 'b1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);
    answers[0]({ done: 0, retryAfterMs: 60_000 });
    await jest.advanceTimersByTimeAsync(0);
    answers[1]({ done: 0, retryAfterMs: 0 });
    answer = takeAll;

    await jest.advanceTimersByTimeAsync(50_000);
    recordIn(requestNamed('c'), queue, 'c1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);
    expect(exports).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(10_000);
    recordIn(requestNamed('d'), queue, 'd1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);

    expect([...exports[2].records].sort()).toEqual(['a1', 'b1', 'c1', 'd1']);
  });

  it('loses no record of another request when the clock goes on while it chooses what to send', async () => {
    const queue = queueWith({ maxWaitMs: 1_000 });
    // Its timer never fires, so its batch stays open
    jest.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => 0 as never);
    recordIn(requestNamed('a'), queue, 'a1');
    await jest.advanceTimersByTimeAsync(1_000 + QUIET_MS - 1);
    recordIn(requestNamed('b'), queue, 'b1');
    let readings = 0;
    const now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now + readings++);

    await jest.advanceTimersByTimeAsync(QUIET_MS);
    await queue.flush();

    expect(exports.flatMap(({ records }) => records).sort()).toEqual(['a1', 'b1']);
  });

  it('keeps only the records that are not done with, and sends them with the next request', async () => {
    const queue = queueWith();
    answer = async () => ({ done: 2 });
    recordIn(requestNamed('a'), queue, 'a1', 'a2', 'a3');
    await jest.advanceTimersByTimeAsync(2 * QUIET_MS);

    recordIn(requestNamed('b'), queue, 'b1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);

    expect(exports.map(({ records }) => records)).toEqual([
      ['a1', 'a2', 'a3'],
      ['a3', 'b1'],
    ]);
  });

  it('keeps at most maxRecords while the collector does not answer, those being sent included', async () => {
    const queue = queueWith({ maxRecords: 5 });
    answer = () => new Promise(() => undefined);
    recordIn(requestNamed('a'), queue, '1', '2', '3');
    await jest.advanceTimersByTimeAsync(2 * QUIET_MS);

    recordIn(undefined, queue, '4', '5', '6', '7');
    answer = takeAll;
    await queue.flush();

    expect(exports.map(({ records }) => records)).toEqual([
      ['1', '2', '3'],
      ['6', '7'],
    ]);
    expect(consoleErrSpy.mock.calls).toEqual([
      ['[OtlpSink] More than 5 entries or 8000000 characters waited for the collector: 2 entries dropped'],
    ]);
  });

  it('leaves out only the record that has no room beside those under way', async () => {
    const queue = queueWith();
    answer = () => new Promise(() => undefined);
    recordIn(requestNamed('a'), queue, 'x'.repeat(7_900_000));
    await jest.advanceTimersByTimeAsync(2 * QUIET_MS);

    recordIn(undefined, queue, '1', '2', 'x'.repeat(200_000), '3');
    answer = takeAll;
    await queue.flush();

    expect(exports[1].records).toEqual(['1', '2', '3']);
    expect(consoleErrSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps the newest records when they are larger than all it may keep', async () => {
    const queue = queueWith();
    const large = 'x'.repeat(5_000_000);

    recordIn(undefined, queue, 'first', large, large, 'last');
    await queue.flush();

    expect(exports[0].records.map(({ length }) => length)).toEqual([large.length, 4]);
  });

  it('leaves out only the record that is larger than all it may keep', async () => {
    const queue = queueWith();

    recordIn(undefined, queue, 'first', 'x'.repeat(8_000_001), 'last');
    await queue.flush();

    expect(exports[0].records).toEqual(['first', 'last']);
  });

  it('counts an export whose request was cut off for no longer than it may take', async () => {
    const queue = queueWith({ maxRecords: 2, maxWaitMs: 1_000 });
    answer = () => new Promise(() => undefined);
    recordIn(requestNamed('a'), queue, '1', '2');
    await jest.advanceTimersByTimeAsync(2 * QUIET_MS);
    answer = takeAll;

    await jest.advanceTimersByTimeAsync(20_001);
    recordIn(requestNamed('b'), queue, '3', '4');
    await jest.advanceTimersByTimeAsync(2 * QUIET_MS);

    expect(exports.map(({ records }) => records)).toEqual([
      ['1', '2'],
      ['3', '4'],
    ]);
  });

  it('sends the records of a request that was cut off before its export with another request', async () => {
    const queue = queueWith({ maxWaitMs: 1_000 });
    const cutOff = requestNamed('a');
    // Its timer never fires
    jest.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => 0 as never);
    recordIn(cutOff, queue, 'a1');

    recordIn(requestNamed('b'), queue, 'b1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);
    await jest.advanceTimersByTimeAsync(1_000);
    recordIn(requestNamed('c'), queue, 'c1');
    await jest.advanceTimersByTimeAsync(QUIET_MS);

    expect(exports.map(({ records }) => records)).toEqual([['b1'], ['a1', 'c1']]);
  });
});
