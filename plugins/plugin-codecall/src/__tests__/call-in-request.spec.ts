/**
 * One call of a CodeCall tool in a request, and what the client's retry finds of it: the round its run goes on in, once,
 * or what it answered when a person's approval let it run.
 */
import { runInInputScope, ToolCredentialsRequiredError, ToolError } from '@frontmcp/sdk';
import { createRootStorage, MemoryStorageAdapter, StorageNotSupportedError } from '@frontmcp/utils';

import { CodeCallBudgetStoreToken } from '../budgets/budget-store';
import CodeCallConfig from '../providers/code-call.config';
import { CodeCallApprovalLedger, CodeCallApprovalLedgerToken } from '../review/approval-ledger';
import type { CarryingExchange } from '../runs/run-continuation';
import { ANSWER_COUNTS_MS } from '../runs/run-starts';
import type { ReachedTool } from '../tools/allowed-tools';
import { CallInRequest, type CallingTool } from '../tools/call-in-request';

const REQUEST = 'codecall.invoke:users.close';
const NOW = 1_900_000_000_000;
const DAY_SECONDS = 24 * 60 * 60;

const CLOSE: ReachedTool = { tool: 'users.close', fullName: 'crm.users.close' };

async function ledgerInMemory(maxEntries = 0) {
  const adapter = new MemoryStorageAdapter();
  await adapter.connect();
  const storage = createRootStorage(adapter).namespace('codecall-approvals');
  return { storage, ledger: new CodeCallApprovalLedger(storage, Date.now, maxEntries) };
}

/** A request's exchange: what it carries on is what the retry's exchange starts with. */
class Exchange implements CarryingExchange {
  readonly values: Map<string, string>;
  stateExpiresAt?: number;
  private readonly settles: Array<(late: Promise<void>) => Promise<void>> = [];
  private readonly ends: Array<() => Promise<unknown>> = [];
  private asked = false;

  constructor(previous?: Exchange) {
    this.values = new Map(previous?.values);
  }

  carried(name: string) {
    return this.values.get(name);
  }

  carry(name: string, value: string | undefined) {
    if (value !== undefined) this.values.set(name, value);
  }

  beforeAsking(settle: (late: Promise<void>) => Promise<void>) {
    if (!this.asked) this.settles.push(settle);
    return !this.asked;
  }

  beforeEnd(end: () => Promise<unknown>) {
    this.ends.push(end);
  }

  /** The last answer goes out, which asks for nothing. */
  async end() {
    await Promise.all(this.ends.splice(0).map((end) => end()));
  }

  /** The answer that asks the client for something goes out; with `late`, without waiting any longer. */
  async ask(late = new Promise<void>(() => undefined)) {
    await Promise.all(this.settles.splice(0).map((settle) => settle(late)));
    this.asked = true;
    return new Exchange(this);
  }
}

interface Setup {
  ledger?: CodeCallApprovalLedger;
  token?: unknown;
  caller?: string;
  maxRecordBytes?: number;
  maxRecordsPerOwner?: number;
}

function toolIn(
  exchange: Exchange | undefined,
  { ledger, token = CodeCallApprovalLedgerToken, caller = 'ada', maxRecordBytes = 1000, maxRecordsPerOwner = 9 }: Setup,
): CallingTool {
  const config = { getAll: () => ({ runs: { maxRecordBytes, maxRecordsPerOwner } }) };
  return {
    tryGet: ((asked: unknown) => (asked === token ? ledger : undefined)) as never,
    get: ((asked: unknown) => (asked === CodeCallConfig ? config : undefined)) as never,
    tryGetContext: () => ({
      verifiedSessionId: caller,
      getMrtrExchange: () => exchange,
    }),
    auth: { isAnonymous: true, user: {} },
  } as unknown as CallingTool;
}

const callIn = (exchange: Exchange | undefined, setup: Setup) => new CallInRequest(toolIn(exchange, setup), REQUEST);
/** Lets the caller still call every tool a kept answer came from. */
const allowed = async () => undefined;
/** The retry's call, which must not run again: what it answers, or why it is refused. */
const answerIn = (retry: Exchange, setup: Setup) =>
  callIn(new Exchange(retry), setup).serve(async (): Promise<unknown> => {
    throw new Error('ran again');
  }, allowed);
/** Lets the calls that were made go on until they wait. */
const settled = () => new Promise((resolve) => setImmediate(resolve));
/** Makes the half minute a call waits for a run that is still at work a short one. */
function waitBriefly() {
  const { setTimeout: start } = globalThis;
  const brief = (run: () => void, ms?: number) => start(run, ms === 30_000 ? 60 : Math.min(ms ?? 0, 5));
  jest.spyOn(globalThis, 'setTimeout').mockImplementation(brief as typeof setTimeout);
}

/** Serves a call that asks the client for something, and gives the request the client sends back. */
async function askedIn(exchange: Exchange, setup: Setup): Promise<{ runId: string; retry: Exchange }> {
  const call = callIn(exchange, setup);
  const signal = Object.assign(new Error('asks'), { code: 'INPUT_REQUIRED', inputRequests: {} });
  Object.setPrototypeOf(signal, ToolError.prototype);
  await expect(
    call.serve(async () => {
      await call.start();
      throw signal;
    }, allowed),
  ).rejects.toBe(signal);
  return { runId: call.runId, retry: await exchange.ask() };
}

/** Serves a call whose tool ran after a person's approval. */
function approvedIn(exchange: Exchange, setup: Setup, answer: unknown = { closed: 'u1' }) {
  const call = callIn(exchange, setup);
  const answered = call.serve(async () => {
    await call.start();
    call.approved = true;
    call.reachesTool(CLOSE, true);
    return answer;
  }, allowed);
  return { call, answered };
}

async function startedIn(exchange: Exchange | undefined, setup: Setup): Promise<CallInRequest> {
  const call = callIn(exchange, setup);
  await call.start();
  return call;
}

describe('CallInRequest', () => {
  afterEach(() => jest.restoreAllMocks());

  it('starts a new run for a request that carries none', async () => {
    const setup = await ledgerInMemory();

    const [first, second] = [await startedIn(new Exchange(), setup), await startedIn(undefined, setup)];

    expect(first.runId).not.toBe(second.runId);
  });

  it('starts a carried round once, and another run for the request that brings it again', async () => {
    const setup = await ledgerInMemory();
    const { runId, retry } = await askedIn(new Exchange(), setup);

    const started = await Promise.all([1, 2, 3].map(() => startedIn(new Exchange(retry), setup)));

    expect(started.filter((call) => call.runId === runId)).toHaveLength(1);
    expect(new Set(started.map((call) => call.runId)).size).toBe(3);
  });

  it('starts the next round of a run that asks again', async () => {
    const setup = await ledgerInMemory();
    const first = await askedIn(new Exchange(), setup);

    const second = await askedIn(new Exchange(first.retry), setup);

    expect(second.runId).toBe(first.runId);
    expect((await startedIn(new Exchange(second.retry), setup)).runId).toBe(first.runId);
    expect((await startedIn(new Exchange(first.retry), setup)).runId).not.toBe(first.runId);
  });

  it('counts an answer for a day after it was asked for, and keeps what tells it was used for longer', async () => {
    const setup = await ledgerInMemory();
    const now = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    const { runId, retry } = await askedIn(new Exchange(), setup);
    const set = jest.spyOn(setup.storage, 'set');

    now.mockReturnValue(NOW + ANSWER_COUNTS_MS - 1000);
    expect((await startedIn(new Exchange(retry), setup)).runId).toBe(runId);
    expect(set).toHaveBeenCalledWith(expect.anything(), expect.anything(), { ifNotExists: true, ttlSeconds: 3601 });
    now.mockReturnValue(NOW + ANSWER_COUNTS_MS);
    expect((await startedIn(new Exchange(retry), setup)).runId).not.toBe(runId);
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('counts an answer for as long as the request it comes with, when that lives longer than a day', async () => {
    const setup = await ledgerInMemory();
    const now = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    const uploading = new Exchange();
    uploading.stateExpiresAt = NOW + 3 * ANSWER_COUNTS_MS;
    const { runId, retry } = await askedIn(uploading, setup);
    const set = jest.spyOn(setup.storage, 'set');

    now.mockReturnValue(NOW + ANSWER_COUNTS_MS);

    expect((await startedIn(new Exchange(retry), setup)).runId).toBe(runId);
    const ttlSeconds = 2 * DAY_SECONDS + 3600;
    expect(set).toHaveBeenCalledWith(expect.anything(), expect.anything(), { ifNotExists: true, ttlSeconds });
  });

  it.each([
    ['answers', async () => 'refused'],
    [
      'fails',
      async () => {
        throw new ToolError('too many calls');
      },
    ],
    [
      'needs credentials',
      async () => {
        throw new ToolCredentialsRequiredError({
          toolId: 'users.close',
          providers: ['crm'],
          authUrl: 'http://127.0.0.1',
        });
      },
    ],
  ])('lets the retry start the round again when its call %s before it reached a tool', async (_how, run) => {
    const { ledger } = await ledgerInMemory();
    const setup = { ledger, token: CodeCallBudgetStoreToken };
    const { runId, retry } = await askedIn(new Exchange(), setup);

    const call = callIn(new Exchange(retry), setup);
    await call.serve<unknown>(() => call.start().then(run), allowed).catch(() => undefined);

    expect(call.runId).toBe(runId);
    expect((await startedIn(new Exchange(retry), setup)).runId).toBe(runId);
    expect((await startedIn(new Exchange(retry), setup)).runId).not.toBe(runId);
  });

  it('lets no tool be reached once its round went back, and gives none back once one was reached', async () => {
    const setup = await ledgerInMemory();
    const { runId, retry } = await askedIn(new Exchange(), setup);

    const ended = callIn(new Exchange(retry), setup);
    await ended.serve(() => ended.start(), allowed);
    expect(ended.reachesTool(CLOSE, true)).toBe(false);
    const reaching = callIn(new Exchange(retry), setup);
    await reaching.serve(async () => {
      await reaching.start();
      expect(reaching.reachesTool(CLOSE, true)).toBe(true);
    }, allowed);

    expect(reaching.runId).toBe(runId);
    expect((await startedIn(new Exchange(retry), setup)).runId).not.toBe(runId);
  });

  it('starts a carried run as often as it comes when no approval is asked for', async () => {
    const { runId, retry } = await askedIn(new Exchange(), {});

    for (let time = 0; time < 2; time++) expect((await startedIn(new Exchange(retry), {})).runId).toBe(runId);
  });

  it('starts nothing when the storage fails, and leaves the round to the next request when it can', async () => {
    const setup = await ledgerInMemory();
    const { runId, retry } = await askedIn(new Exchange(), setup);
    jest.spyOn(setup.storage, 'get').mockRejectedValueOnce(new Error('down'));

    await expect(startedIn(new Exchange(retry), setup)).rejects.toMatchObject({ code: 'RUN_LOOKUP_FAILED' });

    expect((await startedIn(new Exchange(retry), setup)).runId).toBe(runId);
  });

  it('starts no round, and leaves it to a later request, while a memory store holds as many entries as it may', async () => {
    const setup = await ledgerInMemory(1);
    const { runId, retry } = await askedIn(new Exchange(), setup);
    await setup.storage.set('another', 'entry');

    await expect(startedIn(new Exchange(retry), setup)).rejects.toMatchObject({ code: 'RUN_LOOKUP_FAILED' });

    expect(await setup.storage.get('another')).toBe('entry');
    await setup.storage.delete('another');
    expect((await startedIn(new Exchange(retry), setup)).runId).toBe(runId);
  });

  it('says that sending the request again does not help when the storage has no conditional writes', async () => {
    const setup = await ledgerInMemory();
    const { retry } = await askedIn(new Exchange(), setup);
    jest.spyOn(setup.storage, 'set').mockRejectedValue(new StorageNotSupportedError('ifNotExists', 'cloudflare-kv'));

    const refused = startedIn(new Exchange(retry), setup);

    await expect(refused).rejects.toMatchObject({ code: 'APPROVAL_STORAGE_UNSUPPORTED', statusCode: 501 });
    await expect(refused).rejects.toMatchObject({ remedy: { say: expect.stringContaining('does not help') } });
  });

  describe('that a person approved, in a request that then asks for something else', () => {
    it('answers the retry what it answered, without running again, for the same caller only', async () => {
      const setup = await ledgerInMemory();
      const exchange = new Exchange();
      await approvedIn(exchange, setup).answered;
      const retry = await exchange.ask();

      await expect(answerIn(retry, setup)).resolves.toEqual({ closed: 'u1' });
      await expect(answerIn(retry, { ...setup, caller: 'bob' })).rejects.toMatchObject({ code: 'RUN_ALREADY_ENDED' });

      expect(JSON.stringify([...retry.values])).not.toContain('closed');
    });

    it('answers what the judge says instead, given the tools the answer came from', async () => {
      const setup = await ledgerInMemory();
      const exchange = new Exchange();
      const { call, answered } = approvedIn(exchange, setup);
      await answered;
      const judge = jest.fn(async () => 'not for you');

      const again = callIn(await exchange.ask(), setup).serve<unknown>(jest.fn(), judge);

      await expect(again).resolves.toBe('not for you');
      expect(judge).toHaveBeenCalledWith([CLOSE], call.runId);
    });

    it('keeps nothing for a request that asks for nothing', async () => {
      const setup = await ledgerInMemory();
      const keep = jest.spyOn(setup.ledger.starts, 'keepOutcome');

      await approvedIn(new Exchange(), setup).answered;

      expect(keep).not.toHaveBeenCalled();
    });

    it.each<[string, { maxRecordBytes?: number; maxEntries?: number }, Error | undefined]>([
      ['is over runs.maxRecordBytes', { maxRecordBytes: 5 }, undefined],
      ['cannot be stored', {}, new Error('down')],
      ['finds a memory store that is full', { maxEntries: 1 }, undefined],
    ])('refuses the retry when what it answered %s', async (_why, { maxEntries, ...limits }, failure) => {
      const { storage, ledger } = await ledgerInMemory(maxEntries);
      await storage.set('another', 'entry');
      const setup = { ledger, ...limits };
      if (failure) jest.spyOn(ledger.starts, 'keepOutcome').mockRejectedValue(failure);
      const exchange = new Exchange();
      await approvedIn(exchange, setup).answered;

      const again = answerIn(await exchange.ask(), setup);

      await expect(again).rejects.toMatchObject({ code: 'RUN_ALREADY_ENDED' });
    });

    describe('when runs.maxRecordsPerOwner limits the requests of a caller that wait for answers or keep them', () => {
      const inATool = <T>(run: () => T): T => runInInputScope('tool:close-all:1', run);
      /** Whether a call that a tool of the server makes in `exchange` may ask a person. */
      const mayAskIn = (exchange: Exchange, setup: Setup) =>
        inATool(() => {
          const call = callIn(exchange, setup);
          call.release();
          return call.mayAsk();
        });
      /** Serves a call of a tool of the server that takes a place and asks; gives the request the client sends back. */
      const placedIn = (exchange: Exchange, setup: Setup) =>
        inATool(async () => {
          const call = callIn(exchange, setup);
          const signal = Object.assign(new ToolError('asks'), { code: 'INPUT_REQUIRED', inputRequests: {} });
          const answered = call.serve(async () => {
            await call.start();
            if (!(await call.mayAsk())) return 'not asked';
            throw signal;
          }, allowed);
          await answered.catch(() => undefined);
          return exchange.ask();
        });
      /** Serves the approved call of a round, whose request then asks for something else, or is over. */
      const approvedNext = (exchange: Exchange, setup: Setup) =>
        inATool(async () => {
          const { answered } = approvedIn(exchange, setup);
          return answered;
        });

      it('asks nobody once as many wait, and does again when one of them is over', async () => {
        const setup = { ...(await ledgerInMemory()), maxRecordsPerOwner: 2 };
        const first = await placedIn(new Exchange(), setup);
        await placedIn(new Exchange(), setup);

        await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(false);
        await expect(mayAskIn(new Exchange(), { ...setup, caller: 'bob' })).resolves.toBe(true);
        await expect(mayAskIn(new Exchange(), { ...setup, maxRecordsPerOwner: 3 })).resolves.toBe(true);

        const over = new Exchange(first);
        await approvedNext(over, setup);
        await over.end();
        await over.end();
        await expect(mayAskIn(new Exchange(), { ...setup, maxRecordsPerOwner: 3 })).resolves.toBe(true);
        await expect(mayAskIn(new Exchange(), { ...setup, maxRecordsPerOwner: 3 })).resolves.toBe(false);
      });

      it('counts a request that kept an answer also when it is over', async () => {
        const setup = { ...(await ledgerInMemory()), maxRecordsPerOwner: 1 };
        const second = new Exchange(await placedIn(new Exchange(), setup));
        await approvedNext(second, setup);
        const third = new Exchange(await second.ask());

        await inATool(() => answerIn(third, setup));
        await third.end();

        await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(false);
      });

      it('gives a request one place, in all its calls and rounds, also when a call of it was late', async () => {
        const setup = { ...(await ledgerInMemory()), maxRecordsPerOwner: 1 };
        const first = new Exchange();
        expect(await Promise.all([1, 2, 3].map(() => mayAskIn(first, setup)))).toEqual([true, true, true]);
        const other = new Exchange(await placedIn(first, setup));
        const call = inATool(() => callIn(other, setup));
        let end: (answer: string) => void = () => undefined;
        const served = call.serve(async () => {
          await call.start();
          call.approved = true;
          call.reachesTool(CLOSE, true);
          return new Promise<string>((resolve) => (end = resolve));
        }, allowed);
        await settled();
        const retry = await other.ask(Promise.resolve());
        end('closed late');
        await served;

        await expect(mayAskIn(new Exchange(retry), setup)).resolves.toBe(true);
        await expect(inATool(() => answerIn(retry, setup))).resolves.toBe('closed late');
        await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(false);
      });

      it('counts them in this window and the one before', async () => {
        const setup = { ...(await ledgerInMemory()), maxRecordsPerOwner: 1 };
        const now = jest.spyOn(Date, 'now').mockReturnValue(NOW);
        await placedIn(new Exchange(), setup);

        now.mockReturnValue(NOW + ANSWER_COUNTS_MS);
        await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(false);
        now.mockReturnValue(NOW + 2 * ANSWER_COUNTS_MS);
        await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(true);
      });

      it('counts a place from when it was last asked for, not only from when it was taken', async () => {
        const setup = { ...(await ledgerInMemory()), maxRecordsPerOwner: 1 };
        const now = jest.spyOn(Date, 'now').mockReturnValue(NOW);
        const retry = await placedIn(new Exchange(), setup);
        now.mockReturnValue(NOW + ANSWER_COUNTS_MS - 1000);
        const second = new Exchange(retry);
        await approvedNext(second, setup);
        await second.ask();

        now.mockReturnValue(NOW + 2 * ANSWER_COUNTS_MS - 2000);
        await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(false);
        now.mockReturnValue(NOW + 3 * ANSWER_COUNTS_MS);
        await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(true);
      });

      it.each([false, true])(
        'does not count a place that could not be stored (stored all the same: %s)',
        async (is) => {
          const setup = { ...(await ledgerInMemory()), maxRecordsPerOwner: 1 };
          const set = setup.storage.set.bind(setup.storage);
          jest.spyOn(setup.storage, 'set').mockImplementationOnce(async (...entry) => {
            if (is) await set(...entry);
            throw new Error('down');
          });
          await expect(mayAskIn(new Exchange(), setup)).rejects.toMatchObject({ code: 'RUN_LOOKUP_FAILED' });

          await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(true);
          await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(false);
        },
      );

      it('asks for a call the client makes itself, whose request has no later round', async () => {
        const setup = { ...(await ledgerInMemory()), maxRecordsPerOwner: 1 };
        await placedIn(new Exchange(), setup);

        await expect(callIn(new Exchange(), setup).mayAsk()).resolves.toBe(true);
      });

      it('counts none of callers it cannot tell apart', async () => {
        const setup = { ...(await ledgerInMemory()), maxRecordsPerOwner: 1, caller: '' };
        await placedIn(new Exchange(), setup);

        await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(true);
      });

      it('keeps no answer past it, so the retry of a call that found no place is refused', async () => {
        const setup = { ...(await ledgerInMemory()), maxRecordsPerOwner: 1 };
        await placedIn(new Exchange(), setup);
        const exchange = new Exchange();
        await approvedNext(exchange, setup);

        const again = inATool(async () => answerIn(await exchange.ask(), setup));

        await expect(again).rejects.toMatchObject({ code: 'RUN_ALREADY_ENDED' });
      });

      it('asks nobody while a memory store is full, and leaves an answer that came to a later try', async () => {
        const setup = await ledgerInMemory(3);
        const retry = await placedIn(new Exchange(), setup);
        await setup.storage.set('another', 'entry');
        await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(false);

        const call = inATool(() => callIn(new Exchange(retry), setup));
        expect(() => call.checkAnswerIsKept()).toThrow(expect.objectContaining({ code: 'RUN_LOOKUP_FAILED' }));
        await setup.storage.delete('another');
        expect(() => call.checkAnswerIsKept()).not.toThrow();
      });

      it('asks nobody when the places cannot be read, and as before where none can be held', async () => {
        const setup = await ledgerInMemory();
        const holdPlace = jest.spyOn(setup.ledger.starts, 'holdPlace').mockRejectedValue(new Error('down'));
        await expect(mayAskIn(new Exchange(), setup)).rejects.toMatchObject({ code: 'RUN_LOOKUP_FAILED' });

        holdPlace.mockRejectedValue(new StorageNotSupportedError('setIfEquals', 'cloudflare-kv'));
        await expect(mayAskIn(new Exchange(), setup)).resolves.toBe(true);
      });
    });

    it('gets what a script with effects answered that nobody had to approve', async () => {
      const setup = await ledgerInMemory();
      const exchange = new Exchange();
      const call = callIn(exchange, setup);
      await call.serve(async () => {
        await call.start();
        call.reachesTool(CLOSE, true);
        call.next = { runId: call.runId, ended: true };
        return 'closed by a rule';
      }, allowed);

      await expect(answerIn(await exchange.ask(), setup)).resolves.toBe('closed by a rule');
    });

    it('gets what a run that went on from its pause answered before it reached a tool', async () => {
      const setup = await ledgerInMemory();
      const exchange = new Exchange();
      const call = callIn(exchange, setup);
      await call.serve(async () => {
        call.resume(call.runId, []);
        return 'declined';
      }, allowed);

      await expect(answerIn(await exchange.ask(), setup)).resolves.toBe('declined');
    });

    it('goes on from the pause a run that ended before any call was left at', async () => {
      const setup = await ledgerInMemory();
      const exchange = new Exchange();
      const call = callIn(exchange, setup);
      const pauseId = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
      await call.serve(async () => {
        call.resume(call.runId, []);
        call.next = { runId: call.runId, pauseId };
      }, allowed);

      expect(callIn(await exchange.ask(), setup).carried).toEqual({ runId: call.runId, pauseId });
    });

    it('refuses the retry of a call whose tool failed', async () => {
      const setup = await ledgerInMemory();
      const exchange = new Exchange();
      const call = callIn(exchange, setup);
      const failed = call.serve(async () => {
        await call.start();
        call.approved = true;
        call.reachesTool(CLOSE, true);
        throw new ToolError('closed halfway');
      }, allowed);
      await expect(failed).rejects.toThrow('closed halfway');

      const again = answerIn(await exchange.ask(), setup);

      await expect(again).rejects.toMatchObject({ code: 'RUN_ALREADY_ENDED' });
    });
  });

  describe('that is still at work when the answer goes out', () => {
    /** A call whose run reached a tool, and ends as `end` says, once the answer went out without it. */
    async function lateIn(setup: Setup, { approved = true, hasEffects = true, exchange = new Exchange() } = {}) {
      const call = callIn(exchange, setup);
      let end: (outcome: () => unknown) => void = () => undefined;
      const ending = new Promise<() => unknown>((resolve) => (end = resolve));
      const served = call.serve(async () => {
        await call.start();
        call.approved = approved;
        call.reachesTool(CLOSE, hasEffects);
        return (await ending)();
      }, allowed);
      await settled();
      return { call, retry: await exchange.ask(Promise.resolve()), end, served };
    }

    it.each([true, false])(
      'goes on, and the retry gets what it answered once it ended (approved by a person: %s)',
      async (approved) => {
        const setup = await ledgerInMemory();
        const { retry, end, served } = await lateIn(setup, { approved });

        const waiting = answerIn(retry, setup);
        await new Promise((resolve) => setTimeout(resolve, 20));
        end(() => ({ closed: 'u1' }));
        await served;

        await expect(waiting).resolves.toEqual({ closed: 'u1' });
        await expect(answerIn(retry, setup)).resolves.toEqual({ closed: 'u1' });
      },
    );

    it.each([
      ['answered', () => ({ closed: 'u1' })],
      [
        'failed',
        () => {
          throw new ToolError('closed halfway');
        },
      ],
    ])('tells the retry how it ended when it %s just as the answer went out', async (how, outcome) => {
      waitBriefly();
      for (let steps = 0; steps < 20; steps++) {
        const setup = await ledgerInMemory();
        const exchange = new Exchange();
        const call = callIn(exchange, setup);
        let end: () => void = () => undefined;
        const ending = new Promise<void>((resolve) => (end = resolve));
        const served = call.serve(async (): Promise<unknown> => {
          await call.start();
          call.approved = true;
          call.reachesTool(CLOSE, true);
          return ending.then(outcome);
        }, allowed);
        await settled();
        end();
        for (let step = 0; step < steps; step++) await undefined;
        const retry = await exchange.ask(Promise.resolve());
        await served.catch(() => undefined);

        const answer = answerIn(retry, setup);
        if (how === 'answered') await expect(answer).resolves.toEqual({ closed: 'u1' });
        else await expect(answer).rejects.toMatchObject({ code: 'RUN_ALREADY_ENDED' });
      }
    });

    it('is waited for half a minute, in which no other call of the request starts', async () => {
      waitBriefly();
      const setup = await ledgerInMemory();
      const { retry, end, served } = await lateIn(setup);
      const other = async () => {
        const exchange = new Exchange(retry);
        const run = jest.fn(async () => 'ran');
        const call = new CallInRequest(toolIn(exchange, setup), 'codecall.invoke:users.merge');
        const answered = await call.serve(run, allowed).catch((error: unknown) => error);
        return { answered, started: run.mock.calls.length, carried: await exchange.ask() };
      };

      const refused = {
        code: 'RUN_STILL_RUNNING',
        remedy: { say: expect.stringContaining('Send the same request again') },
      };
      await expect(answerIn(retry, setup)).rejects.toMatchObject(refused);
      const { answered, started, carried } = await other();
      expect(answered).toMatchObject(refused);
      expect(started).toBe(0);
      expect(carried.values).toEqual(retry.values);
      end(() => ({ closed: 'u1' }));
      await served;

      expect(await other()).toMatchObject({ answered: 'ran', started: 1 });
    });

    it('is no longer waited for when the request is cancelled, or how it ended cannot be read', async () => {
      waitBriefly();
      const setup = await ledgerInMemory();
      const { retry } = await lateIn(setup);
      const startIn = (signal: AbortSignal) => {
        const tool = { ...toolIn(new Exchange(retry), setup), signal };
        return new CallInRequest(tool, 'codecall.invoke:users.merge').serve(async () => 'ran', allowed);
      };

      await expect(startIn(AbortSignal.abort())).rejects.toMatchObject({ code: 'REQUEST_CANCELLED' });
      jest.spyOn(setup.ledger.starts, 'outcomeOf').mockRejectedValue(new Error('down'));
      await expect(startIn(new AbortController().signal)).rejects.toMatchObject({ code: 'RUN_LOOKUP_FAILED' });
    });

    it.each([
      ['it failed', {}],
      ['its answer is too large to keep', { maxRecordBytes: 5 }],
    ])('tells the retry that it ended when %s', async (_how, limits) => {
      const setup = { ...(await ledgerInMemory()), ...limits };
      const { retry, end, served } = await lateIn(setup);
      end(() => {
        if ('maxRecordBytes' in limits) return { closed: 'u1' };
        throw new ToolError('closed halfway');
      });
      await served.catch(() => undefined);

      await expect(answerIn(retry, setup)).rejects.toMatchObject({ code: 'RUN_ALREADY_ENDED' });
    });

    it('lets the retry go on with it when it stopped for the client meanwhile', async () => {
      const setup = await ledgerInMemory();
      const { call, retry, end, served } = await lateIn(setup);
      const pauseId = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
      end(() => {
        call.next = { runId: call.runId, pauseId };
        return undefined;
      });
      await served;

      const next = callIn(new Exchange(retry), setup);
      await expect(next.serve(async () => next.carried, allowed)).resolves.toEqual({ runId: call.runId, pauseId });
    });

    it('answers a later round only with how the round before it ended, when both left it at work', async () => {
      waitBriefly();
      const setup = await ledgerInMemory();
      const first = await lateIn(setup);
      const next = { runId: first.call.runId, round: '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b', until: Date.now() + 9999 };
      first.end(() => {
        first.call.next = next;
        return undefined;
      });
      await first.served;

      const second = await lateIn(setup, { exchange: new Exchange(first.retry) });
      expect(second.call.runId).toBe(first.call.runId);
      await expect(answerIn(second.retry, setup)).rejects.toMatchObject({ code: 'RUN_STILL_RUNNING' });
      second.end(() => ({ closed: 'u1' }));
      await second.served;

      await expect(answerIn(second.retry, setup)).resolves.toEqual({ closed: 'u1' });
    });

    it('ends when it reached only tools without effects, and the retry runs it again', async () => {
      const setup = await ledgerInMemory();
      const { call, retry, end, served } = await lateIn(setup, { approved: false, hasEffects: false });

      expect(call.abandoned?.aborted).toBe(true);
      expect(call.reachesTool(CLOSE, true)).toBe(false);
      end(() => 'read');
      await served;

      expect(retry.values.size).toBe(0);
      await expect(callIn(retry, setup).serve(async () => 'read again', allowed)).resolves.toBe('read again');
    });

    it('stays paused when it was to go on from its pause only then', async () => {
      const exchange = new Exchange();
      const call = callIn(exchange, await ledgerInMemory());
      await exchange.ask(Promise.resolve());

      expect(call.resume(call.runId, [])).toBe(false);
    });

    it('runs nothing when it had not started, and leaves its round to the retry', async () => {
      const setup = await ledgerInMemory();
      const { runId, retry } = await askedIn(new Exchange(), setup);
      const exchange = new Exchange(retry);
      const call = callIn(exchange, setup);
      const next = await exchange.ask(Promise.resolve());

      await expect(call.serve(() => call.start(), allowed)).rejects.toMatchObject({ code: 'REQUEST_ANSWERED' });

      expect((await startedIn(next, setup)).runId).toBe(runId);
    });

    it('does not begin once the answer went out', async () => {
      const setup = await ledgerInMemory();
      const exchange = new Exchange();
      await exchange.ask();

      expect(() => callIn(exchange, setup)).toThrow(expect.objectContaining({ code: 'REQUEST_ANSWERED' }));
    });

    it('is not waited for once it was released', async () => {
      const setup = await ledgerInMemory();
      const exchange = new Exchange();
      const call = callIn(exchange, setup);
      void call.serve(() => new Promise(() => undefined), allowed);
      call.release();

      expect((await exchange.ask()).values.size).toBe(0);
    });
  });
});
