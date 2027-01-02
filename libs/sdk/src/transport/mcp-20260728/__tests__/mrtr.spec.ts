import { InputRequiredSignal, InvalidInputError, MissingClientCapabilityError } from '../../../errors';
import { buildInputRequiredResult, MrtrExchange, SETTLE_LIMIT_MS } from '../mrtr';
import { computeRequestBinding, decodeRequestState, type RequestStateBinding } from '../request-state';

const BINDING: RequestStateBinding = {
  principal: 'user-1',
  binding: computeRequestBinding('tools/call', { name: 'confirm', arguments: { action: 'deploy' } }),
};

const ELICITATION_CAPABLE = { elicitation: { form: {} } };
const SAMPLING_CAPABLE = { sampling: {} };
const ROOTS_CAPABLE = { roots: {} };

const PENDING = {
  message: 'Proceed?',
  requestedSchema: { type: 'object', properties: { confirmed: { type: 'boolean' } } },
};

const SAMPLE = {
  messages: [{ role: 'user', content: { type: 'text', text: 'Capital of France?' } }],
  maxTokens: 100,
};

function exchange(overrides: Partial<ConstructorParameters<typeof MrtrExchange>[0]> = {}) {
  return new MrtrExchange({ clientCapabilities: {}, binding: BINDING, ...overrides });
}

function capture(fn: () => unknown): InputRequiredSignal {
  try {
    fn();
  } catch (error) {
    if (error instanceof InputRequiredSignal) return error;
    throw error;
  }
  throw new Error('expected InputRequiredSignal');
}

describe('MrtrExchange — elicitation', () => {
  it('raises InputRequiredSignal on the first unanswered elicitation', () => {
    const signal = capture(() => exchange({ clientCapabilities: ELICITATION_CAPABLE }).resolveElicitation(PENDING));

    expect(signal.inputRequests['elicitation-1']).toMatchObject({
      method: 'elicitation/create',
      params: { message: 'Proceed?' },
    });
    expect(typeof signal.requestState).toBe('string');
  });

  it('returns a recorded answer instead of asking again', () => {
    const ex = exchange({
      clientCapabilities: ELICITATION_CAPABLE,
      inputResponses: { 'elicitation-1': { action: 'accept', content: { confirmed: true } } },
    });

    expect(ex.resolveElicitation(PENDING)).toEqual({ status: 'accept', content: { confirmed: true } });
  });

  it('asks under a key of any name, and takes the answer given to it', () => {
    const clientCapabilities = ELICITATION_CAPABLE;
    const signal = capture(() => exchange({ clientCapabilities }).resolveElicitation(PENDING, 'constructor'));
    expect(Object.keys(signal.inputRequests)).toEqual(['constructor']);

    const ex = exchange({ clientCapabilities, inputResponses: { constructor: { action: 'decline' } } as never });
    expect(ex.resolveElicitation(PENDING, 'constructor')).toMatchObject({ status: 'decline' });
  });

  describe('an answer to the question of this place', () => {
    /** An answer to each question of `signal`. */
    const answersTo = ({ inputRequests }: InputRequiredSignal) =>
      Object.fromEntries(
        Object.keys(inputRequests).map((key) => [key, { action: 'accept', content: { confirmed: true } }]),
      );
    /** The exchange of the retry of `signal`, with an answer to each of its questions. */
    const retryOf = (signal: InputRequiredSignal) => {
      const state = decodeRequestState(signal.requestState, BINDING);
      if (!state.ok) throw new Error(state.reason);
      return exchange({
        clientCapabilities: ELICITATION_CAPABLE,
        carriedResponses: state.responses,
        carriedValues: state.carried,
        inputResponses: answersTo(signal),
      });
    };
    /** The same, for a `requestState` that cannot be verified any more. */
    const lateRetryOf = (signal: InputRequiredSignal, rejection: 'expired' | 'bad-signature') =>
      exchange({
        clientCapabilities: ELICITATION_CAPABLE,
        inputResponses: answersTo(signal),
        receivedRequestState: { value: signal.requestState, rejection },
      });
    const asked = () =>
      capture(() => exchange({ clientCapabilities: ELICITATION_CAPABLE }).resolveElicitation(PENDING));
    const ANOTHER = { ...PENDING, message: 'Proceed with all of them?' };

    it('is returned while the question is the one the client was sent', () => {
      expect(retryOf(asked()).resolveElicitation(PENDING)).toMatchObject({ status: 'accept' });
    });

    it.each([
      ['message', ANOTHER],
      ['schema', { ...PENDING, requestedSchema: { type: 'object', properties: { confirmed: { type: 'string' } } } }],
    ])('is asked for again, under a key of its own, when the %s is another one', (_label, question) => {
      const signal = capture(() => retryOf(asked()).resolveElicitation(question));

      expect(signal.inputRequests).toMatchObject({ 'elicitation-1.1': { params: { message: question.message } } });
      expect(retryOf(signal).resolveElicitation(question)).toMatchObject({ status: 'accept' });
    });

    it('is told apart for each of several questions asked at once', () => {
      const first = exchange({ clientCapabilities: ELICITATION_CAPABLE });
      const signal = capture(() => first.resolveElicitation(PENDING));
      capture(() => first.resolveElicitation(PENDING));

      const retry = retryOf(signal);
      expect(retry.resolveElicitation(PENDING)).toMatchObject({ status: 'accept' });
      expect(Object.keys(capture(() => retry.resolveElicitation(ANOTHER)).inputRequests)).toEqual(['elicitation-2.1']);
    });

    it.each(['expired', 'bad-signature'] as const)('is told apart when the requestState is refused (%s)', (reason) => {
      expect(lateRetryOf(asked(), reason).resolveElicitation(PENDING)).toMatchObject({ status: 'accept' });

      const signal = capture(() => lateRetryOf(asked(), reason).resolveElicitation(ANOTHER));
      expect(Object.keys(signal.inputRequests)).toEqual(['elicitation-1.1']);
    });

    it('is counted each time the question changed, by a listener that may end the call', () => {
      const changes: number[] = [];
      const count = (n: number) => void changes.push(n);
      const second = capture(() => retryOf(asked()).resolveElicitation(ANOTHER, undefined, count));
      const third = capture(() => retryOf(second).resolveElicitation(PENDING, undefined, count));

      expect(retryOf(third).resolveElicitation(PENDING, undefined, count)).toMatchObject({ status: 'accept' });
      expect(changes).toEqual([1, 2]);
      const end = () => {
        throw new InvalidInputError('ended');
      };
      expect(() => retryOf(third).resolveElicitation(ANOTHER, undefined, end)).toThrow('ended');
    });
  });

  it('accepts the `status` spelling as well as `action`', () => {
    const ex = exchange({
      clientCapabilities: ELICITATION_CAPABLE,
      inputResponses: { 'elicitation-1': { status: 'decline' } },
    });

    expect(ex.resolveElicitation(PENDING)).toEqual({ status: 'decline' });
  });

  it('defaults an answer with no action to cancel', () => {
    const ex = exchange({ clientCapabilities: ELICITATION_CAPABLE, inputResponses: { 'elicitation-1': {} } });
    expect(ex.resolveElicitation(PENDING)).toEqual({ status: 'cancel' });
  });

  it('rejects an explicit null action instead of reading it as cancel', () => {
    const ex = exchange({
      clientCapabilities: ELICITATION_CAPABLE,
      inputResponses: { 'elicitation-1': { action: null, status: 'accept' } },
    });

    expect(() => ex.resolveElicitation(PENDING)).toThrow(InvalidInputError);
  });

  it('rejects an action whose string conversion throws', () => {
    const ex = exchange({
      clientCapabilities: ELICITATION_CAPABLE,
      inputResponses: { 'elicitation-1': { action: { toString: null } } },
    });

    expect(() => ex.resolveElicitation(PENDING)).toThrow(InvalidInputError);
  });

  it.each([
    ['a string', 'accept'],
    ['a number', 1],
    ['an array', ['accept']],
  ])('rejects an answer that is %s instead of an object', (_kind, answer) => {
    const ex = exchange({
      clientCapabilities: ELICITATION_CAPABLE,
      inputResponses: { 'elicitation-1': answer as unknown as Record<string, unknown> },
    });

    expect(() => ex.resolveElicitation(PENDING)).toThrow(InvalidInputError);
  });

  it('derives keys from call order so a replayed tool lines up', () => {
    const ex = exchange({
      clientCapabilities: ELICITATION_CAPABLE,
      inputResponses: {
        'elicitation-1': { action: 'accept', content: { step: 1 } },
        'elicitation-2': { action: 'accept', content: { step: 2 } },
      },
    });

    expect(ex.resolveElicitation(PENDING)).toEqual({ status: 'accept', content: { step: 1 } });
    expect(ex.resolveElicitation(PENDING)).toEqual({ status: 'accept', content: { step: 2 } });
  });

  it('asks for the next step once earlier answers are exhausted', () => {
    const ex = exchange({
      clientCapabilities: ELICITATION_CAPABLE,
      inputResponses: { 'elicitation-1': { action: 'accept', content: { step: 1 } } },
    });

    ex.resolveElicitation(PENDING);
    expect(() => ex.resolveElicitation(PENDING)).toThrow(InputRequiredSignal);
  });

  it('carries earlier answers forward through requestState', () => {
    const first = { 'elicitation-1': { action: 'accept', content: { step: 1 } } };
    const ex = exchange({ clientCapabilities: ELICITATION_CAPABLE, carriedResponses: first });

    expect(ex.resolveElicitation(PENDING)).toEqual({ status: 'accept', content: { step: 1 } });

    // The follow-up ask must re-encode what we already know, or a multi-step
    // tool would never converge.
    const signal = capture(() => ex.resolveElicitation(PENDING));
    expect(decodeRequestState(signal.requestState, BINDING)).toMatchObject({ ok: true, responses: first });
  });

  it('lets a fresh inputResponse win over a carried one', () => {
    const ex = exchange({
      clientCapabilities: ELICITATION_CAPABLE,
      carriedResponses: { 'elicitation-1': { action: 'decline' } },
      inputResponses: { 'elicitation-1': { action: 'accept', content: { confirmed: true } } },
    });

    expect(ex.resolveElicitation(PENDING)).toEqual({ status: 'accept', content: { confirmed: true } });
  });

  it('demands the elicitation capability before asking', () => {
    // The spec forbids emitting an inputRequests entry the client never said it
    // supports, so this must fail rather than ask.
    let error: unknown;
    try {
      exchange().resolveElicitation(PENDING);
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(MissingClientCapabilityError);
    expect((error as MissingClientCapabilityError).requiredCapabilities).toEqual({ elicitation: { form: {} } });
  });

  it('still resolves a recorded answer without the capability declared', () => {
    const ex = exchange({ inputResponses: { 'elicitation-1': { action: 'accept', content: { confirmed: true } } } });
    expect(ex.resolveElicitation(PENDING)).toEqual({ status: 'accept', content: { confirmed: true } });
  });
});

describe('MrtrExchange — a named elicitation', () => {
  it('asks under the name it is given', () => {
    const signal = capture(() =>
      exchange({ clientCapabilities: ELICITATION_CAPABLE }).resolveElicitation(PENDING, 'connect-github'),
    );

    expect(Object.keys(signal.inputRequests)).toEqual(['connect-github']);
  });

  it('leaves the numbered keys of the other questions as they are, asked or not', () => {
    const answers = {
      'connect-github': { action: 'accept' },
      'elicitation-1': { action: 'accept', content: { confirmed: true } },
    };
    const askedFirst = exchange({ clientCapabilities: ELICITATION_CAPABLE, inputResponses: answers });
    const notAsked = exchange({ clientCapabilities: ELICITATION_CAPABLE, inputResponses: answers });

    expect(askedFirst.resolveElicitation(PENDING, 'connect-github')).toEqual({ status: 'accept' });
    expect(askedFirst.resolveElicitation(PENDING)).toEqual({ status: 'accept', content: { confirmed: true } });
    expect(notAsked.resolveElicitation(PENDING)).toEqual({ status: 'accept', content: { confirmed: true } });
  });
});

describe('MrtrExchange — sampling', () => {
  it('raises a sampling/createMessage input request', () => {
    const signal = capture(() => exchange({ clientCapabilities: SAMPLING_CAPABLE }).resolveSampling(SAMPLE));

    expect(signal.inputRequests['sampling-1']).toMatchObject({
      method: 'sampling/createMessage',
      params: { maxTokens: 100 },
    });
  });

  it('returns the recorded completion on replay', () => {
    const answer = { role: 'assistant', content: { type: 'text', text: 'Paris' }, model: 'claude-x' };
    const ex = exchange({ clientCapabilities: SAMPLING_CAPABLE, inputResponses: { 'sampling-1': answer } });

    expect(ex.resolveSampling(SAMPLE)).toEqual(answer);
  });

  it('demands the sampling capability', () => {
    expect(() => exchange().resolveSampling(SAMPLE)).toThrow(MissingClientCapabilityError);
  });

  it('forwards includeContext "none" even without context support', () => {
    const signal = capture(() =>
      exchange({ clientCapabilities: SAMPLING_CAPABLE }).resolveSampling({ ...SAMPLE, includeContext: 'none' }),
    );
    expect(signal.inputRequests['sampling-1']?.params?.['includeContext']).toBe('none');
  });

  it('drops deprecated includeContext values when the client lacks context support', () => {
    // `thisServer` / `allServers` are deprecated; sending them to a client that
    // never declared `sampling.context` would ask for something unsupported.
    const signal = capture(() =>
      exchange({ clientCapabilities: SAMPLING_CAPABLE }).resolveSampling({ ...SAMPLE, includeContext: 'thisServer' }),
    );
    expect(signal.inputRequests['sampling-1']?.params?.['includeContext']).toBeUndefined();
  });

  it('forwards deprecated includeContext values when context support is declared', () => {
    const signal = capture(() =>
      exchange({ clientCapabilities: { sampling: { context: {} } } }).resolveSampling({
        ...SAMPLE,
        includeContext: 'thisServer',
      }),
    );
    expect(signal.inputRequests['sampling-1']?.params?.['includeContext']).toBe('thisServer');
  });

  it('omits optional params that were not supplied', () => {
    const signal = capture(() => exchange({ clientCapabilities: SAMPLING_CAPABLE }).resolveSampling(SAMPLE));
    const params = signal.inputRequests['sampling-1']?.params ?? {};
    expect(params['systemPrompt']).toBeUndefined();
    expect(params['temperature']).toBeUndefined();
  });
});

describe('MrtrExchange — roots', () => {
  it('raises a roots/list input request', () => {
    const signal = capture(() => exchange({ clientCapabilities: ROOTS_CAPABLE }).resolveRoots());
    expect(signal.inputRequests['roots-1']).toMatchObject({ method: 'roots/list' });
  });

  it('returns the recorded roots on replay', () => {
    const ex = exchange({
      clientCapabilities: ROOTS_CAPABLE,
      inputResponses: { 'roots-1': { roots: [{ uri: 'file:///work', name: 'work' }] } },
    });

    expect(ex.resolveRoots()).toEqual({ roots: [{ uri: 'file:///work', name: 'work' }] });
  });

  it('normalizes a malformed roots answer to an empty list', () => {
    const ex = exchange({ clientCapabilities: ROOTS_CAPABLE, inputResponses: { 'roots-1': { roots: 'nope' } } });
    expect(ex.resolveRoots()).toEqual({ roots: [] });
  });

  it('demands the roots capability', () => {
    expect(() => exchange().resolveRoots()).toThrow(MissingClientCapabilityError);
  });
});

describe('MrtrExchange — mixed kinds', () => {
  it('keys each kind independently so counters never collide', () => {
    const ex = exchange({ clientCapabilities: { ...ELICITATION_CAPABLE, ...SAMPLING_CAPABLE } });

    const first = capture(() => ex.resolveElicitation(PENDING));
    expect(Object.keys(first.inputRequests)).toEqual(['elicitation-1']);

    const second = capture(() => ex.resolveSampling(SAMPLE));
    // The pending map accumulates across the run, so the retry is asked for both.
    expect(Object.keys(second.inputRequests).sort()).toEqual(['elicitation-1', 'sampling-1']);
  });
});

describe('buildInputRequiredResult', () => {
  it('produces the interim result envelope', () => {
    const signal = new InputRequiredSignal(
      { 'elicitation-1': { method: 'elicitation/create', params: {} } },
      'state-blob',
    );

    expect(buildInputRequiredResult(signal)).toEqual({
      resultType: 'input_required',
      inputRequests: { 'elicitation-1': { method: 'elicitation/create', params: {} } },
      requestState: 'state-blob',
    });
  });
});

describe('the interim result of a call that asks for more later', () => {
  it('holds the requests and the state as they were when it was built', () => {
    const ex = exchange({ clientCapabilities: { ...ELICITATION_CAPABLE, ...SAMPLING_CAPABLE } });
    const result = buildInputRequiredResult(capture(() => ex.resolveElicitation(PENDING)));
    capture(() => ex.resolveSampling(SAMPLE));

    expect(Object.keys(result['inputRequests'] as object)).toEqual(['elicitation-1']);
  });
});

describe('MrtrExchange — elicitation modes', () => {
  const URL_PENDING = { ...PENDING, mode: 'url' as const, url: 'https://example.com/approve' };

  it('treats a bare `elicitation: {}` as implicit form support', () => {
    const signal = capture(() => exchange({ clientCapabilities: { elicitation: {} } }).resolveElicitation(PENDING));
    expect(signal.inputRequests['elicitation-1']?.method).toBe('elicitation/create');
  });

  it('refuses url mode when the client declared only form', () => {
    // URL elicitation sends the user out of band, so it is never implicit — a
    // form-only client cannot service it.
    let error: unknown;
    try {
      exchange({ clientCapabilities: { elicitation: { form: {} } } }).resolveElicitation(URL_PENDING);
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(MissingClientCapabilityError);
    expect((error as MissingClientCapabilityError).requiredCapabilities).toEqual({ elicitation: { url: {} } });
  });

  it('allows url mode when the client declared it', () => {
    const signal = capture(() =>
      exchange({ clientCapabilities: { elicitation: { url: {} } } }).resolveElicitation(URL_PENDING),
    );
    expect(signal.inputRequests['elicitation-1']?.params?.['mode']).toBe('url');
  });

  it('refuses form mode when the client declared only url', () => {
    expect(() => exchange({ clientCapabilities: { elicitation: { url: {} } } }).resolveElicitation(PENDING)).toThrow(
      MissingClientCapabilityError,
    );
  });
});

describe('MrtrExchange — what an answer carries of the calls beside the one that asked', () => {
  const asking = () => exchange({ clientCapabilities: ELICITATION_CAPABLE });
  const carriedIn = (requestState: string) => {
    const decoded = decodeRequestState(requestState, BINDING);
    return (name: string) => (decoded.ok ? decoded.carried?.[name] : undefined);
  };

  it('has what was carried after the question was asked', () => {
    const ex = asking();
    const signal = capture(() => ex.resolveElicitation(PENDING));

    ex.carry('spec.call', 'ended');

    expect(carriedIn(signal.requestState)('spec.call')).toBe('ended');
  });

  it('has what the calls at work carry once they settled, also of one that begins meanwhile', async () => {
    const ex = asking();
    let stop: () => void = () => undefined;
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    ex.beforeAsking(async () => {
      await stopped;
      ex.carry('spec.first', 'ended');
      ex.beforeAsking(async () => ex.carry('spec.second', 'ended'));
    });
    const signal = capture(() => ex.resolveElicitation(PENDING));

    const settled = signal.settle();
    stop();
    await settled;

    const carried = carriedIn(signal.requestState);
    expect([carried('spec.first'), carried('spec.second')]).toEqual(['ended', 'ended']);
  });

  it('waits a limited time, and tells each call when it is over', async () => {
    jest.useFakeTimers();
    try {
      const ex = asking();
      ex.beforeAsking(async (late) => {
        await late;
        ex.carry('spec.call', 'still running');
      });
      const signal = capture(() => ex.resolveElicitation(PENDING));
      const settled = jest.fn();
      const settling = signal.settle().then(settled);

      await jest.advanceTimersByTimeAsync(SETTLE_LIMIT_MS - 1);
      expect(settled).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await settling;

      expect(carriedIn(signal.requestState)('spec.call')).toBe('still running');
    } finally {
      jest.useRealTimers();
    }
  });

  it('is built although a call fails to settle, and takes no call that begins after it', async () => {
    const ex = asking();
    const settle = jest.fn(async () => undefined);
    ex.beforeAsking(async () => Promise.reject(new Error('down')));
    const signal = capture(() => ex.resolveElicitation(PENDING));

    await signal.settle();

    expect(ex.beforeAsking(settle)).toBe(false);
    await signal.settle();
    expect(settle).not.toHaveBeenCalled();
  });
});
