/**
 * E2E: entries with a JSON Schema or a TypeBox schema in a Cloudflare Worker (workerd), which refuses to run code made
 * from text (`new Function`), as Ajv makes it for each schema.
 */
import { CodecallWorker as FixtureWorker } from './helpers/codecall-worker';

describe('JSON Schemas on Cloudflare Workers (workerd)', () => {
  let worker: FixtureWorker;

  beforeAll(async () => {
    worker = await FixtureWorker.start('fixture-json-schemas');
  }, 170000);

  afterAll(async () => {
    await worker?.stop();
  });

  const textOf = async (tool: string, args: Record<string, unknown>) => {
    const answer = await worker.callToolAsking(tool, args);
    return { isError: answer.isError === true, text: answer.content?.map((part) => part.text).join('\n') ?? '' };
  };

  it.each(['plan_trip', 'plan_trip_typebox'])('checks the arguments of %s', async (tool) => {
    const taken = await worker.callToolAsking(tool, { city: 'Rome, Paris', days: 2 });
    expect(taken.isError).toBeFalsy();
    expect(taken.content?.[0]?.text).toContain('Rome, Paris');

    for (const args of [{ days: 2 }, { city: 'Rome', days: 0 }, { city: 'Rome', days: 1.5 }]) {
      const refused = await textOf(tool, args);
      expect(refused).toEqual({ isError: true, text: expect.stringMatching(/city|days/) });
    }
  });

  it('checks a result against its outputSchema', async () => {
    expect((await textOf('plan_trip', { city: 'Rome', days: 30 })).isError).toBe(false);
    expect((await textOf('plan_trip', { city: 'Rome', days: 31 })).isError).toBe(true);
  });

  it('refuses a text that a pattern takes too long to match', async () => {
    const cities = (count: number) => Array(count).fill('Rome').join(', ');

    expect((await textOf('plan_trip', { city: cities(500) })).isError).toBe(false);
    expect(await textOf('plan_trip', { city: `${cities(20)},` })).toEqual({
      isError: true,
      text: expect.stringContaining('a text of 119 characters is not matched with the pattern '),
    });
  });

  it('checks the answer to an elicitation with a JSON Schema form', async () => {
    const ask = async (approver: string) => {
      const asked = await worker.callToolAsking('approve_trip');
      expect(asked.resultType).toBe('input_required');
      const [key] = Object.keys(asked.inputRequests ?? {});
      return worker.callToolAsking(
        'approve_trip',
        {},
        {
          inputResponses: { [key]: { action: 'accept', content: { approver } } },
          requestState: asked.requestState,
        },
      );
    };

    expect((await ask('Ada')).content?.[0]?.text).toContain('Ada');
    expect((await ask('ada')).isError).toBe(true);
  });
});
