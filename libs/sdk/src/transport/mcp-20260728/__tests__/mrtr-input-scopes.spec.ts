/**
 * Input scopes and carried values of the MRTR exchange (protocol 2026-07-28). Calls that run in their own input scope
 * get keys of their own, so two calls asking at once never take each other's answer, whatever order they ask in on
 * the retry. A value the server carries to the retry rides in the `requestState`, bound like the answers.
 */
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

  it('keeps an explicit input key as it is', () => {
    const signal = signalOf(() =>
      runInInputScope('codecall/r1/1', () => exchange().resolveElicitation(QUESTION, 'connect-github')),
    );
    expect(Object.keys(signal.inputRequests)).toEqual(['connect-github']);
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
