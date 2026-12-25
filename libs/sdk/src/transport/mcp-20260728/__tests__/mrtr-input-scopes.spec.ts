/**
 * Input scopes and carried values of the MRTR exchange (protocol 2026-07-28). Calls that run in their own input scope
 * get keys of their own, so two calls asking at once never take each other's answer, whatever order they ask in on
 * the retry. A value the server carries to the retry rides in the `requestState`, bound like the answers.
 */
import { randomUUID } from '@frontmcp/utils';

import { getInputScope, runInInputScope } from '../../../context/input-scope';
import { InputRequiredSignal } from '../../../errors';
import { MrtrExchange } from '../mrtr';
import { computeRequestBinding, decodeRequestState, type RequestStateBinding } from '../request-state';

const BINDING: RequestStateBinding = {
  principal: 'user-1',
  binding: computeRequestBinding('tools/call', { name: 'run', arguments: { script: 'deploy()' } }),
};

const QUESTION = { message: 'Proceed?', requestedSchema: { type: 'object', properties: {} } };

function exchange(overrides: Partial<ConstructorParameters<typeof MrtrExchange>[0]> = {}): MrtrExchange {
  return new MrtrExchange({ clientCapabilities: { elicitation: { form: {} } }, binding: BINDING, ...overrides });
}

function signalOf(fn: () => unknown): InputRequiredSignal {
  try {
    fn();
  } catch (error) {
    if (error instanceof InputRequiredSignal) return error;
    throw error;
  }
  throw new Error('expected InputRequiredSignal');
}

describe('runInInputScope', () => {
  it('names the scope of the running code, nested scopes joined with /', () => {
    expect(getInputScope()).toBeUndefined();
    runInInputScope('run-1', () => {
      expect(getInputScope()).toBe('run-1');
      runInInputScope('2', () => expect(getInputScope()).toBe('run-1/2'));
      expect(getInputScope()).toBe('run-1');
    });
    expect(getInputScope()).toBeUndefined();
  });

  it('follows each async call chain on its own', async () => {
    const seen = await Promise.all(
      ['a', 'b'].map((scope) =>
        runInInputScope(scope, async () => {
          await new Promise((resolve) => setTimeout(resolve, scope === 'a' ? 5 : 0));
          return getInputScope();
        }),
      ),
    );
    expect(seen).toEqual(['a', 'b']);
  });
});

describe('MrtrExchange input scopes', () => {
  it('keys a request inside a scope under it, counting per scope', () => {
    const ex = exchange();
    const first = signalOf(() => runInInputScope('codecall/r1/1', () => ex.resolveElicitation(QUESTION)));
    signalOf(() => runInInputScope('codecall/r1/2', () => ex.resolveElicitation(QUESTION)));
    signalOf(() => ex.resolveElicitation(QUESTION));

    expect(Object.keys(first.inputRequests).sort()).toEqual([
      'codecall/r1/1/elicitation-1',
      'codecall/r1/2/elicitation-1',
      'elicitation-1',
    ]);
  });

  it('gives each scope its own answer when the calls ask in the other order on the retry', () => {
    const ex = exchange({
      inputResponses: {
        'codecall/r1/1/elicitation-1': { action: 'accept', content: { pick: 'first' } },
        'codecall/r1/2/elicitation-1': { action: 'accept', content: { pick: 'second' } },
      },
    });

    const second = runInInputScope('codecall/r1/2', () => ex.resolveElicitation(QUESTION));
    const first = runInInputScope('codecall/r1/1', () => ex.resolveElicitation(QUESTION));

    expect(first.content).toEqual({ pick: 'first' });
    expect(second.content).toEqual({ pick: 'second' });
  });

  it("never answers a scope's request with an unscoped answer", () => {
    const ex = exchange({ inputResponses: { 'elicitation-1': { action: 'accept', content: {} } } });

    const signal = signalOf(() => runInInputScope('codecall/r2/1', () => ex.resolveElicitation(QUESTION)));

    expect(Object.keys(signal.inputRequests)).toEqual(['codecall/r2/1/elicitation-1']);
  });

  it('sends no request a scope took back, and those of the others', () => {
    const ex = exchange();
    signalOf(() => runInInputScope('codecall/r1/1', () => ex.resolveElicitation(QUESTION)));
    signalOf(() => runInInputScope('codecall/r1/script', () => ex.resolveElicitation(QUESTION)));
    const other = signalOf(() => runInInputScope('codecall/r11/1', () => ex.resolveElicitation(QUESTION)));

    ex.withdraw('codecall/r1');

    expect(Object.keys(other.inputRequests)).toEqual(['codecall/r11/1/elicitation-1']);
  });

  it('takes back the requests of a scope in the calling scope only', () => {
    const ex = exchange();
    const ask = (step: string) =>
      signalOf(() =>
        runInInputScope(step, () => runInInputScope('codecall/r1', () => ex.resolveElicitation(QUESTION))),
      );
    ask('first');
    const signal = ask('second');

    runInInputScope('first', () => ex.withdraw('codecall/r1'));

    expect(Object.keys(signal.inputRequests)).toEqual(['second/codecall/r1/elicitation-1']);
  });

  it('keeps an explicit input key as it is', () => {
    const signal = signalOf(() =>
      runInInputScope('codecall/r1/1', () => exchange().resolveElicitation(QUESTION, 'connect-github')),
    );
    expect(Object.keys(signal.inputRequests)).toEqual(['connect-github']);
  });
});

/** Asks the client in `scope`. */
const askIn = (ex: MrtrExchange, scope: string) => () => runInInputScope(scope, () => ex.resolveElicitation(QUESTION));

describe('MrtrExchange call scopes', () => {
  const call = (city: string) => ({ prefix: 'tool:book:', name: 'book', args: { city, nights: 2 } });
  const scriptCall = (city: string, place: number) => ({ ...call(city), prefix: 'run/', place, exact: true });
  /** The exchange of the retry of a request in which `ex` asked: what its verified state carries. */
  const retryOf = (ex: MrtrExchange): MrtrExchange => {
    const state = decodeRequestState(ex.requestState(), BINDING);
    if (!state.ok) throw new Error(state.reason);
    return exchange({ carriedValues: state.carried });
  };
  /** An exchange in which each call asked, in this order. */
  const askedBy = (...cities: string[]): MrtrExchange => {
    const ex = exchange();
    for (const city of cities) signalOf(askIn(ex, ex.callScope(call(city))));
    return ex;
  };

  it('names a call by its tool and its place among the calls of that tool', () => {
    const ex = exchange();

    expect([ex.callScope(call('Oslo')), ex.callScope(call('Rome')), ex.callScope(call('Oslo'))]).toEqual([
      'tool:book:1',
      'tool:book:2',
      'tool:book:3',
    ]);
    expect(ex.callScope({ ...call('Oslo'), prefix: 'tool:pay:', name: 'pay' })).toBe('tool:pay:1');
    expect(runInInputScope('step', () => ex.callScope(call('Oslo')))).toBe('tool:book:1');
  });

  it('gives a call the scope it asked in, wherever the retry makes it', () => {
    const retry = retryOf(askedBy('Oslo', 'Rome'));

    expect(retry.callScope(call('Rome'))).toBe('tool:book:2');
    expect(retry.callScope(call('Oslo'))).toBe('tool:book:1');
    expect(retry.callScope(call('Bonn'))).toBe('tool:book:3');
  });

  it('gives equal calls the scopes they asked in, in turn', () => {
    const retry = retryOf(askedBy('Oslo', 'Oslo'));

    expect([retry.callScope(call('Oslo')), retry.callScope(call('Oslo'))]).toEqual(['tool:book:1', 'tool:book:2']);
  });

  it('gives a call no place where another one asked', () => {
    expect(retryOf(askedBy('Oslo at 9:00')).callScope(call('Oslo at 9:05'))).toBe('tool:book:2');

    const ex = exchange();
    signalOf(askIn(ex, ex.callScope(scriptCall('Oslo', 2))));
    const retry = retryOf(ex);
    expect(retry.callScope(scriptCall('Rome', 2))).toBe('run/3');
    expect(retry.callScope(scriptCall('Oslo', 3))).toBe('run/2');
  });

  it('leaves out the scopes of the calls before the first one that runs', () => {
    const ex = exchange();
    signalOf(askIn(ex, ex.callScope(scriptCall('Oslo', 1))));

    expect(retryOf(ex).callScope({ ...scriptCall('Oslo', 3), since: 2 })).toBe('run/3');
  });

  it('gives a call that carries something to the retry the scope it had, though it asked nothing', () => {
    const ex = exchange();
    for (const city of ['Oslo', 'Rome', 'Bonn']) {
      runInInputScope(ex.callScope(call(city)), () => ex.beforeAsking(async () => undefined));
    }
    const retry = retryOf(ex);

    expect(['Bonn', 'Oslo', 'Rome'].map((city) => retry.callScope(call(city)))).toEqual([
      'tool:book:3',
      'tool:book:1',
      'tool:book:2',
    ]);
  });

  it('counts from the start again for calls that are made again in the request', () => {
    const inputResponses = { 'run/1/elicitation-1': { action: 'accept', content: { ok: true } } };
    const ex = exchange({ inputResponses });
    const answerOf = () => runInInputScope(ex.callScope(scriptCall('Oslo', 1)), () => ex.resolveElicitation(QUESTION));
    const first = answerOf();

    ex.restartCalls('run/');

    expect(answerOf()).toEqual(first);
  });

  it('counts from the start again in the scopes inside those calls', () => {
    const inputResponses = { 'run/1/page:7/elicitation-1': { action: 'accept', content: { ok: true } } };
    const ex = exchange({ inputResponses });
    const answerOf = () =>
      runInInputScope(ex.callScope(scriptCall('Oslo', 1)), () =>
        runInInputScope('page:7', () => ex.resolveElicitation(QUESTION)),
      );
    const first = answerOf();

    ex.restartCalls('run/');

    expect(answerOf()).toEqual(first);
  });

  it('gives an answer in a scope that names its question to one of the calls that are made again', () => {
    const inputResponses = { 'run/approval/a1/elicitation-1': { action: 'accept', content: { ok: true } } };
    const ex = exchange({ inputResponses });
    const ask = () => {
      ex.nameQuestion('run/approval/a1');
      return runInInputScope('run/approval/a1', () => ex.resolveElicitation(QUESTION));
    };
    expect(ask().status).toBe('accept');

    ex.restartCalls('run/');

    expect(Object.keys(signalOf(ask).inputRequests)).toEqual(['run/approval/a1/elicitation-2']);
  });

  it('carries no name or argument of a call to the client', () => {
    const [body = ''] = askedBy('Oslo').requestState().split('.');

    expect(Buffer.from(body, 'base64url').toString('utf8')).not.toMatch(/Oslo|nights/);
  });

  it('takes a call whose arguments are no JSON for another one each time', () => {
    const args: Record<string, unknown> = {};
    args['self'] = args;

    const odd = { prefix: 'tool:book:', name: 'book', args };
    const ex = exchange();
    signalOf(askIn(ex, ex.callScope(odd)));

    expect(retryOf(ex).callScope(odd)).toBe('tool:book:2');
  });

  it('counts the calls of a resumed call on from restored counts', () => {
    const ex = exchange();
    ex.callScope(call('Oslo'));
    const counts = ex.inputCounts();
    const resumed = retryOf(askedBy('Oslo', 'Oslo'));

    expect(counts).toEqual({ 'tool:book:': { calls: 1 } });
    resumed.restoreInputCounts(counts);

    expect(resumed.callScope(call('Oslo'))).toBe('tool:book:2');
  });

  it('gives a call after the ones a resumed call made no scope of theirs, though it is equal to one', () => {
    const resumed = retryOf(askedBy('Oslo'));
    resumed.restoreInputCounts({ 'tool:book:': { calls: 1 } });

    expect(resumed.callScope(call('Oslo'))).toBe('tool:book:2');
  });
});

describe('MrtrExchange answers of nested calls', () => {
  interface Made {
    args: Record<string, unknown>;
    asks: string[];
    exact?: boolean;
    /** The calls it makes itself, before it asks. */
    makes?: Made[];
  }
  const book = (args: Record<string, unknown>, ...asks: string[]): Made => ({ args, asks });
  /** How often the exchange said that a question changed, each time it said so. */
  let changes: number[] = [];
  beforeEach(() => (changes = []));
  const changed = (times: number) => void changes.push(times);

  /** Runs one call: what it got for each question, up to the first one it waits for. */
  function run(ex: MrtrExchange, { args, asks, exact, makes = [] }: Made): string[] {
    const scope = ex.callScope({ prefix: 'tool:book:', name: 'book', args, exact });
    return runInInputScope(scope, () => {
      const got = makes.flatMap((made) => run(ex, made));
      for (const message of asks) {
        if (got.at(-1) === 'waits') break;
        try {
          const elicitationId = randomUUID();
          const url = message.startsWith('http') && {
            mode: 'url' as const,
            url: `${message}?state=${elicitationId}`,
            elicitationId,
          };
          got.push(String(ex.resolveElicitation({ ...QUESTION, message, ...url }, undefined, changed).content));
        } catch (error) {
          if (!(error instanceof InputRequiredSignal)) throw error;
          got.push('waits');
        }
      }
      return got;
    });
  }

  /**
   * Makes the calls of each run in one request, whose client answers a question with its text and the run it was asked
   * in: what each call got, run by run.
   */
  function converse(...runs: Made[][]): string[][][] {
    let next = {};
    return runs.map((calls, at) => {
      const ex = exchange({ clientCapabilities: { elicitation: { form: {}, url: {} } }, ...next });
      const got = calls.map((call) => run(ex, call));
      const { inputRequests } = signalOf(askIn(ex, `after run ${at + 1}`));
      const state = decodeRequestState(ex.requestState(), BINDING);
      if (!state.ok) throw new Error(state.reason);
      const inputResponses = Object.fromEntries(
        Object.entries(inputRequests).map(([key, { params }]) => [
          key,
          { action: 'accept', content: `${(params as { message: string }).message} ${at + 1}` },
        ]),
      );
      next = { inputResponses, carriedResponses: state.responses, carriedValues: state.carried };
      return got;
    });
  }

  it.each([
    ['names its item', (item: string) => `Book ${item}?`],
    ['is the same for each', () => 'Sure?'],
  ])('asks about each item of a list that gets shorter as its calls end, when the question %s', (_how, ask) => {
    const item = (name: string) => book({ name }, ask(name));

    const got = converse([item('a')], [item('a'), item('b')], [item('b'), item('c')], [item('c')]);

    expect(got).toEqual([
      [['waits']],
      [[`${ask('a')} 1`], ['waits']],
      [[`${ask('b')} 2`], ['waits']],
      [[`${ask('c')} 3`]],
    ]);
  });

  it('asks each question once in calls that start in another order on each run', () => {
    const [a, b] = [book({ name: 'a' }, 'Book a?'), book({ name: 'b' }, 'Book b?')];

    expect(converse([a], [b, a], [a, b])).toEqual([
      [['waits']],
      [['waits'], ['Book a? 1']],
      [['Book a? 1'], ['Book b? 2']],
    ]);
  });

  it('gives a call whose arguments change on each run the answers to the questions it asks again', () => {
    const at = (time: number) => [
      book({ time, name: 'a' }, 'Sure?', 'With breakfast?'),
      book({ time, name: 'b' }, 'Sure?'),
    ];

    expect(converse(at(1), at(2), at(3))).toEqual([
      [['waits'], ['waits']],
      [['Sure? 1', 'waits'], ['Sure? 1']],
      [['Sure? 1', 'With breakfast? 2'], ['Sure? 1']],
    ]);
  });

  it('gives it the answer to the same question wherever the run makes it, when no other call asked the same', () => {
    const at = (time: number, name: string) => book({ time, name }, `Book ${name}?`);

    expect(converse([at(1, 'a'), at(1, 'b')], [at(2, 'b'), at(2, 'a')])[1]).toEqual([['Book b? 1'], ['Book a? 1']]);
  });

  it('gives it no answer to another question, and none a call before it in the list got', () => {
    expect(converse([book({ time: 1 }, 'At 1?')], [book({ time: 2 }, 'At 2?')])[1]).toEqual([['waits']]);

    const [gone, b, c, d] = ['a', 'b', 'c', 'd'].map((name) => book({ name }, 'Sure?')) as [Made, Made, Made, Made];
    // b runs in the place of a, which asked the same
    expect(converse([gone], [b, c], [c, d]).at(-1)).toEqual([['Sure? 2'], ['waits']]);
    // c runs in the place of b, which read its answer before
    expect(converse([b], [b], [c]).at(-1)).toEqual([['waits']]);
  });

  it('asks again in a call whose arguments are not of the server', () => {
    const chosen = (name: string): Made => ({ args: { name }, asks: ['Sure?'], exact: true });
    const agent = (...makes: Made[]): Made => ({ args: {}, asks: [], makes });

    const got = converse([agent(chosen('a'))], [agent(chosen('b'))], [agent(chosen('b'), chosen('a'))]);

    expect(got).toEqual([[['waits']], [['waits']], [['Sure? 2', 'Sure? 1']]]);
  });

  it('finds the answers of the calls a changing call makes, each by its tool and arguments', () => {
    const at = (time: number, ...names: string[]): Made => ({
      args: { time },
      asks: ['Done?'],
      makes: names.map((name) => book({ name }, 'Sure?')),
    });

    const got = converse([at(1, 'a')], [at(2, 'a', 'b')], [at(3, 'b', 'a')], [at(4, 'a', 'b', 'c')], [at(5, 'c')]);

    expect(got.map(([call]) => call)).toEqual([
      ['waits'],
      ['Sure? 1', 'waits'],
      ['Sure? 2', 'Sure? 1', 'waits'],
      ['Sure? 1', 'Sure? 2', 'waits'],
      ['Sure? 4', 'Done? 3'],
    ]);
  });

  it('takes a page to open for the same question, though its id is another one each time, also in its address', () => {
    const page = (time: number) => book({ time }, 'http://127.0.0.1/consent');

    expect(converse([page(1)], [page(2)])[1]).toEqual([['http://127.0.0.1/consent 1']]);
  });

  it('takes a page at another address for another question, also when its id is in the address', () => {
    const open = (ex: MrtrExchange, bill: string) =>
      runInInputScope(ex.callScope({ prefix: 'tool:pay:', name: 'pay', args: { bill } }), () =>
        ex.resolveElicitation({
          ...QUESTION,
          mode: 'url',
          url: `http://127.0.0.1/pay/${bill}`,
          elicitationId: bill,
        }),
      );
    const clientCapabilities = { elicitation: { url: {} } };
    const first = exchange({ clientCapabilities });
    const [key = ''] = Object.keys(signalOf(() => open(first, 'bill-1')).inputRequests);
    const state = decodeRequestState(first.requestState(), BINDING);
    const carriedValues = state.ok ? state.carried : undefined;
    const next = exchange({ clientCapabilities, carriedValues, inputResponses: { [key]: { action: 'accept' } } });

    expect(Object.keys(signalOf(() => open(next, 'bill-2')).inputRequests)).toEqual(['tool:pay:2/elicitation-1']);
  });

  it('says how often a call whose arguments change asked another question instead of the last one', () => {
    const at = (time: number) => [book({ time }, `At ${time}?`), book({ time, twin: true }, `Twin at ${time}?`)];

    const got = converse(at(1), at(2), at(3));

    expect(got).toEqual([
      [['waits'], ['waits']],
      [['waits'], ['waits']],
      [['waits'], ['waits']],
    ]);
    expect(changes).toEqual([1, 1, 2, 2]);
    expect(converse(at(1), at(2), at(1)).at(-1)).toEqual([['At 1? 1'], ['Twin at 1? 1']]);
  });

  it('counts no question that comes after one that was answered, was asked again or was taken back', () => {
    const at = (time: number, name: string) => book({ time, name }, `Book ${name}?`);
    converse([at(1, 'a')], [at(2, 'a'), at(2, 'b')], [at(3, 'b'), at(3, 'c')], [at(4, 'c'), at(4, 'd')]);
    converse([at(1, 'a'), at(1, 'b')], [at(2, 'b'), at(2, 'a'), at(2, 'c')]);
    expect(changes).toEqual([]);

    const first = exchange();
    run(first, at(1, 'a'));
    first.withdraw('tool:book:1');
    const state = decodeRequestState(first.requestState(), BINDING);
    run(exchange({ carriedValues: state.ok ? state.carried : undefined }), at(2, 'b'));
    expect(changes).toEqual([]);
  });

  it('counts no question of a call whose arguments are not of the server', () => {
    const chosen = (name: string): Made => ({ args: { name }, asks: [`Book ${name}?`], exact: true });

    converse([chosen('a')], [chosen('b')], [chosen('c')]);

    expect(changes).toEqual([]);
  });

  it('counts a changed prompt for the model of the client as a changed question', () => {
    const sample = (ex: MrtrExchange, time: number) =>
      runInInputScope(ex.callScope({ prefix: 'tool:draft:', name: 'draft', args: { time } }), () =>
        ex.resolveSampling({ messages: [`Draft of ${time}`], maxTokens: 9 }, changed),
      );
    let carriedValues: Record<string, string> | undefined;
    for (const time of [1, 2, 3]) {
      const ex = exchange({ clientCapabilities: { sampling: {} }, carriedValues });
      signalOf(() => sample(ex, time));
      const state = decodeRequestState(ex.requestState(), BINDING);
      carriedValues = state.ok ? state.carried : undefined;
    }

    expect(changes).toEqual([1, 2]);
  });

  it.each([
    ['of a call whose arguments change', true],
    ['of the tool the client calls', false],
  ])('gives the question that a scope %s names its answer, though its words are others by then', (_whose, isNested) => {
    const ask = (ex: MrtrExchange, time: number, bill: string) => {
      const asks = () => {
        ex.nameQuestion(`approval/${bill}`);
        return runInInputScope(`approval/${bill}`, () =>
          ex.resolveElicitation({ ...QUESTION, message: `${bill}: ${60 - time} seconds left` }, undefined, changed),
        );
      };
      if (!isNested) return asks();
      return runInInputScope(ex.callScope({ prefix: 'tool:book:', name: 'book', args: { time } }), asks);
    };
    const first = exchange();
    const [key = ''] = Object.keys(signalOf(() => ask(first, 1, 'bill-1')).inputRequests);
    const state = decodeRequestState(first.requestState(), BINDING);
    const retry = () =>
      exchange({
        carriedValues: state.ok ? state.carried : undefined,
        inputResponses: { [key]: { action: 'accept', content: 'yes' } },
      });

    expect(ask(retry(), 2, 'bill-1').content).toBe('yes');
    expect(changes).toEqual([]);
    expect(Object.keys(signalOf(() => ask(retry(), 2, 'bill-2')).inputRequests)).toEqual([
      expect.stringContaining('approval/bill-2/'),
    ]);
  });

  it('gives a call after the ones a resumed call made none of their answers', () => {
    const inputResponses = { 'tool:book:1/elicitation-1': { action: 'accept', content: {} } };
    const first = exchange();
    run(first, book({ time: 1 }, 'Sure?'));
    const state = decodeRequestState(first.requestState(), BINDING);
    const resumed = exchange({ inputResponses, carriedValues: state.ok ? state.carried : undefined });
    resumed.restoreInputCounts({ 'tool:book:': { calls: 1 } });

    expect(run(resumed, book({ time: 2 }, 'Sure?'))).toEqual(['waits']);
  });

  it('carries a value on under the name it had, for the same call and for one whose arguments changed', () => {
    const nameIn = (ex: MrtrExchange, args: Record<string, unknown>, what: string) =>
      runInInputScope(ex.callScope({ prefix: 'tool:book:', name: 'book', args }), () => {
        ex.beforeAsking(async () => undefined);
        return ex.nameOf(`run/${getInputScope()}`, what);
      });
    const retried = (ex: MrtrExchange) => {
      const state = decodeRequestState(ex.requestState(), BINDING);
      return exchange({ carriedValues: state.ok ? state.carried : undefined });
    };
    const first = exchange();
    expect(nameIn(first, { time: 1 }, 'close a')).toBe('run/tool:book:1');

    const second = retried(first);
    expect(nameIn(second, { time: 2 }, 'close a')).toBe('run/tool:book:1');
    expect(nameIn(second, { time: 2 }, 'close b')).toBe('run/tool:book:3');
    const third = retried(second);
    expect(nameIn(third, { time: 2 }, 'close a')).toBe('run/tool:book:1');

    expect(exchange().nameOf('run/1', 'close a')).toBe('run/1');
  });

  it('takes back a question that is asked again under the key of an earlier run', () => {
    const first = exchange();
    run(first, book({ time: 1 }, 'Sure?'));
    const state = decodeRequestState(first.requestState(), BINDING);
    const ex = exchange({ carriedValues: state.ok ? state.carried : undefined });
    const scope = ex.callScope({ prefix: 'tool:book:', name: 'book', args: { time: 2 } });
    const signal = signalOf(() =>
      runInInputScope(scope, () => ex.resolveElicitation({ ...QUESTION, message: 'Sure?' })),
    );
    expect(Object.keys(signal.inputRequests)).toEqual(['tool:book:1/elicitation-1']);

    ex.withdraw(scope);

    expect(signal.inputRequests).toEqual({});
  });
});

describe('MrtrExchange end', () => {
  it('is told to who asked for it once, when the last answer goes out', async () => {
    const ex = exchange();
    const told = jest.fn(async () => undefined);
    ex.beforeEnd(told);
    ex.beforeEnd(async () => {
      throw new Error('down');
    });

    await ex.end();
    await ex.end();

    expect(told).toHaveBeenCalledTimes(1);
  });

  it('is told to nobody when an answer that asks the client for something went out', async () => {
    const ex = exchange();
    const told = jest.fn(async () => undefined);
    ex.beforeEnd(told);

    await ex.settle();
    await ex.end();

    expect(told).not.toHaveBeenCalled();
  });
});

describe('MrtrExchange carried values', () => {
  it('carries a value to the retry in the requestState, bound to the caller and the request', () => {
    const ex = exchange();
    ex.carry('codecall.run', '{"runId":"r1"}');

    const signal = signalOf(() => ex.resolveElicitation(QUESTION));
    const decoded = decodeRequestState(signal.requestState, BINDING);

    expect(decoded).toMatchObject({ ok: true, carried: { 'codecall.run': '{"runId":"r1"}' } });
    expect(decodeRequestState(signal.requestState, { ...BINDING, principal: 'user-2' })).toEqual({
      ok: false,
      reason: 'principal-mismatch',
    });
  });

  it('reads the values the previous round carried, and carries them on unless replaced or dropped', () => {
    const ex = exchange({ carriedValues: { 'codecall.run': 'first', other: 'kept' } });

    expect(ex.carried('codecall.run')).toBe('first');
    ex.carry('codecall.run', 'second');
    ex.carry('other', undefined);
    expect(ex.carried('codecall.run')).toBe('first');

    const decoded = decodeRequestState(ex.requestState(), BINDING);
    expect(decoded).toMatchObject({ ok: true, carried: { 'codecall.run': 'second' } });
    expect(decoded.ok && decoded.carried?.['other']).toBeUndefined();
  });

  it('carries nothing a client wrote into an unsigned or tampered state', () => {
    const forged = Buffer.from(JSON.stringify({ r: {}, c: { 'codecall.run': 'theirs' } }), 'utf8').toString(
      'base64url',
    );
    const state = exchange().requestState();

    expect(decodeRequestState(`${forged}.${state.slice(state.lastIndexOf('.') + 1)}`, BINDING)).toEqual({
      ok: false,
      reason: 'bad-signature',
    });
  });

  it('tells a retry (answers, or carried state) from a first request', () => {
    expect(exchange().retried).toBe(false);
    expect(exchange({ inputResponses: { 'elicitation-1': { action: 'accept' } } }).retried).toBe(true);
    expect(exchange({ carriedValues: { 'codecall.run': 'r1' } }).retried).toBe(true);
  });

  it('tells a retry nothing verified belongs to: a state that failed verification, or answers without one', () => {
    const inputResponses = { 'elicitation-1': { action: 'accept' } };
    const carriedValues = { 'codecall.run': 'r1' };

    expect(exchange({ inputResponses }).unverifiedRetry).toBe(true);
    expect(exchange({ receivedRequestState: { value: 'x', rejection: 'expired' } }).unverifiedRetry).toBe(true);
    expect(exchange().unverifiedRetry).toBe(false);
    expect(exchange({ inputResponses, receivedRequestState: { value: 'x' } }).unverifiedRetry).toBe(false);
    // A resumed task has its answers and values from its record, and no state
    expect(exchange({ carriedResponses: inputResponses, carriedValues }).unverifiedRetry).toBe(false);
  });

  it('reads no inherited or non-string value as carried', () => {
    const ex = exchange({ carriedValues: JSON.parse('{"__proto__":"x"}') });
    expect(ex.carried('toString')).toBeUndefined();
    expect(ex.carried('__proto__')).toBe('x');
  });
});

describe('MrtrExchange input counts', () => {
  const answered = { action: 'accept', content: {} };

  it("reads the counts of the calling code's scope and the scopes inside it", () => {
    const ex = exchange({ inputResponses: { 'call/elicitation-1': answered, 'call/x/elicitation-1': answered } });
    runInInputScope('call', () => ex.resolveElicitation(QUESTION));
    runInInputScope('call/x', () => ex.resolveElicitation(QUESTION));
    signalOf(() => runInInputScope('other', () => ex.resolveElicitation(QUESTION)));

    const counts = runInInputScope('call', () => ex.inputCounts());

    expect(counts).toEqual({
      call: { elicitation: 1, sampling: 0, roots: 0 },
      'call/x': { elicitation: 1, sampling: 0, roots: 0 },
    });
  });

  it('counts on from restored counts, so a resumed call asks under the key it had', () => {
    const ex = exchange({ inputResponses: { 'elicitation-2': { action: 'accept', content: { tip: 7 } } } });

    ex.restoreInputCounts({ '': { elicitation: 1 } });

    expect(ex.resolveElicitation(QUESTION)).toEqual({ status: 'accept', content: { tip: 7 } });
  });

  it('reads counts that are no counts as none', () => {
    const ex = exchange();

    ex.restoreInputCounts({ '': { elicitation: -1, sampling: 'two', roots: 1.5 } });
    ex.restoreInputCounts(undefined);
    ex.restoreInputCounts('elicitation-9');

    expect(ex.inputCounts()).toEqual({ '': { elicitation: 0, sampling: 0, roots: 0 } });
    expect(Object.keys(signalOf(() => ex.resolveElicitation(QUESTION)).inputRequests)).toEqual(['elicitation-1']);
  });
});
