import type { EvalCase } from '../eval-file';
import { matchesExpected, runEvalSuite, type EvalMessage, type EvalModel, type EvalRunOptions } from '../runner';

type Turn = { content?: string; call?: { name: string; arguments: Record<string, unknown> } };

/** A model that plays the turns scripted for the prompt, one completion each; `pick` chooses a script per run. */
function scriptedModel(scripts: Record<string, Turn[][]>): EvalModel & { prompts: EvalMessage[][] } {
  const runsByPrompt = new Map<string, number>();
  const prompts: EvalMessage[][] = [];
  return {
    prompts,
    async completion({ messages }) {
      prompts.push([...messages]);
      const prompt = String(messages[0].content);
      const assistantTurns = messages.filter((message) => message.role === 'assistant').length;
      if (assistantTurns === 0) runsByPrompt.set(prompt, (runsByPrompt.get(prompt) ?? -1) + 1);
      const variants = scripts[prompt];
      const turns = variants[(runsByPrompt.get(prompt) ?? 0) % variants.length];
      const turn = turns[assistantTurns] ?? { content: 'done' };
      return {
        content: turn.content ?? null,
        toolCalls: turn.call ? [{ id: `call-${assistantTurns}`, ...turn.call }] : undefined,
      };
    },
  };
}

const client = {
  async callTool(name: string, args?: Record<string, unknown>) {
    if (name === 'add') return { content: [{ type: 'text', text: String(Number(args?.a) + Number(args?.b)) }] };
    if (name === 'weather') return { content: [], structuredContent: { city: args?.city, temp: 21 } };
    throw new Error(`Tool ${name} not found`);
  },
};

const addCase: EvalCase = { name: 'adds', prompt: 'What is 2 + 3?', expect: { tool: 'add', args: { a: 2, b: 3 } } };

function optionsWith(model: EvalModel, overrides: Partial<EvalRunOptions> = {}): EvalRunOptions {
  return { model, client, tools: [], runs: 1, maxSteps: 5, timeoutMs: 1000, minPassRate: 1, ...overrides };
}

describe('matchesExpected', () => {
  it('matches objects on the keys expected names, arrays item by item, and other values exactly', () => {
    expect(matchesExpected({ a: 2 }, { a: 2, b: 3 })).toBe(true);
    expect(matchesExpected({ a: 2 }, { a: '2' })).toBe(false);
    expect(matchesExpected({ filter: { tags: ['x', 'y'] } }, { filter: { tags: ['x', 'y'] } })).toBe(true);
    expect(matchesExpected(['x'], ['x', 'y'])).toBe(false);
    expect(matchesExpected({ missing: 1 }, {})).toBe(false);
  });

  it('matches $contains in any case and $regex', () => {
    expect(matchesExpected({ city: { $contains: 'paris' } }, { city: 'Paris, France' })).toBe(true);
    expect(matchesExpected({ city: { $contains: 'rome' } }, { city: 'Paris' })).toBe(false);
    expect(matchesExpected({ date: { $regex: '^\\d{4}-\\d{2}-\\d{2}$' } }, { date: '2026-12-01' })).toBe(true);
    expect(matchesExpected({ date: { $regex: '^\\d{4}$' } }, { date: 2026 })).toBe(false);
  });
});

describe('runEvalSuite', () => {
  it('counts passed and failed cases, and gates the overall pass rate', async () => {
    const model = scriptedModel({
      'What is 2 + 3?': [[{ call: { name: 'add', arguments: { a: 2, b: 3 } } }, { content: '5' }]],
      'Weather in Paris?': [[{ content: 'It is sunny.' }]],
    });
    const cases: EvalCase[] = [addCase, { name: 'weather', prompt: 'Weather in Paris?', expect: { tool: 'weather' } }];

    const strict = await runEvalSuite(cases, optionsWith(model));
    expect(strict).toMatchObject({ ok: false, passed: 1, runs: 2, passRate: 0.5, minPassRate: 1 });
    expect(strict.cases.map(({ name, passed, runs, passRate }) => ({ name, passed, runs, passRate }))).toEqual([
      { name: 'adds', passed: 1, runs: 1, passRate: 1 },
      { name: 'weather', passed: 0, runs: 1, passRate: 0 },
    ]);
    expect(strict.cases[1].results[0].failures).toEqual(['expected a call to weather; tools called: none']);

    expect((await runEvalSuite(cases, optionsWith(model, { minPassRate: 0.5 }))).ok).toBe(true);
  });

  it('reports a pass rate per case over several runs', async () => {
    const model = scriptedModel({
      'What is 2 + 3?': [
        [{ call: { name: 'add', arguments: { a: 2, b: 3 } } }],
        [{ call: { name: 'add', arguments: { a: 3, b: 2 } } }],
      ],
    });
    const report = await runEvalSuite([addCase], optionsWith(model, { runs: 4, minPassRate: 0.5 }));
    expect(report).toMatchObject({ ok: true, passed: 2, runs: 4, passRate: 0.5 });
    expect(report.cases[0].results[1].failures).toEqual(['add was called with {"a":3,"b":2}, not {"a":2,"b":3}']);
  });

  it('feeds tool results back to the model and checks resultContains', async () => {
    const model = scriptedModel({
      'Weather in Paris?': [[{ call: { name: 'weather', arguments: { city: 'Paris' } } }, { content: '21 degrees' }]],
    });
    const passing: EvalCase = {
      name: 'weather',
      prompt: 'Weather in Paris?',
      expect: { tool: 'weather', args: { city: { $contains: 'paris' } }, resultContains: '"TEMP":21' },
    };
    const report = await runEvalSuite([passing], optionsWith(model));
    expect(report.ok).toBe(true);
    expect(report.cases[0].results[0].calls).toEqual([
      { name: 'weather', args: { city: 'Paris' }, result: '{"city":"Paris","temp":21}', isError: false },
    ]);
    expect(model.prompts[1].at(-1)).toEqual({
      role: 'tool',
      content: '{"city":"Paris","temp":21}',
      toolCallId: 'call-0',
      name: 'weather',
    });

    const failing = { ...passing, expect: { tool: 'weather', resultContains: 'snow' } };
    const failed = await runEvalSuite([failing], optionsWith(model));
    expect(failed.cases[0].results[0].failures).toEqual(['the result of weather does not contain "snow"']);
  });

  it('needs every expectation of a case met', async () => {
    const model = scriptedModel({
      'Add, then weather': [[{ call: { name: 'add', arguments: { a: 1, b: 1 } } }]],
    });
    const evalCase: EvalCase = {
      name: 'both',
      prompt: 'Add, then weather',
      expect: [{ tool: 'add' }, { tool: 'weather' }],
    };
    const report = await runEvalSuite([evalCase], optionsWith(model));
    expect(report.cases[0].results[0]).toMatchObject({
      passed: false,
      failures: ['expected a call to weather; tools called: add'],
    });
  });

  it('records a tool that throws as an error result the model reads', async () => {
    const model = scriptedModel({ 'Use a missing tool': [[{ call: { name: 'missing', arguments: {} } }]] });
    const report = await runEvalSuite(
      [{ name: 'missing', prompt: 'Use a missing tool', expect: { tool: 'missing' } }],
      optionsWith(model),
    );
    expect(report.cases[0].results[0]).toMatchObject({
      passed: true,
      calls: [{ name: 'missing', args: {}, result: 'Tool missing not found', isError: true }],
    });
  });

  it('dispatches no tool call after the run timed out', async () => {
    const dispatched: string[] = [];
    const slowClient = {
      async callTool(name: string) {
        dispatched.push(name);
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    };
    const twoCalls: EvalModel = {
      completion: async () => ({
        content: null,
        toolCalls: [
          { id: 'first', name: 'slow', arguments: {} },
          { id: 'second', name: 'write', arguments: {} },
        ],
      }),
    };
    const report = await runEvalSuite(
      [{ name: 'slow', prompt: 'Go', expect: { tool: 'slow' } }],
      optionsWith(twoCalls, { client: slowClient, timeoutMs: 20 }),
    );
    expect(report.cases[0].results[0].failures).toEqual(['timed out after 20 ms']);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(dispatched).toEqual(['slow']);
  });

  it('fails a run that takes longer than the timeout, and goes on with the next case', async () => {
    let aborted = false;
    const stuck: EvalModel = {
      completion: (_prompt, _tools, options) =>
        new Promise((resolve) => {
          options?.signal?.addEventListener('abort', () => {
            aborted = true;
            resolve({ content: null });
          });
        }),
    };
    const report = await runEvalSuite([addCase, { ...addCase, name: 'second' }], optionsWith(stuck, { timeoutMs: 20 }));
    expect(report.cases.map((evalCase) => evalCase.results[0].failures)).toEqual([
      ['timed out after 20 ms'],
      ['timed out after 20 ms'],
    ]);
    expect(aborted).toBe(true);
  });

  it('fails a run whose model call fails, and stops a model that keeps calling tools at maxSteps', async () => {
    const failing: EvalModel = { completion: async () => Promise.reject(new Error('rate limited')) };
    const failed = await runEvalSuite([addCase], optionsWith(failing));
    expect(failed.cases[0].results[0]).toEqual({ passed: false, calls: [], failures: ['rate limited'] });

    const looping = scriptedModel({
      'What is 2 + 3?': [Array(10).fill({ call: { name: 'add', arguments: { a: 2, b: 3 } } })],
    });
    const report = await runEvalSuite([addCase], optionsWith(looping, { maxSteps: 3 }));
    expect(report.cases[0].results[0].calls).toHaveLength(3);
    expect(report.ok).toBe(true);
  });
});
