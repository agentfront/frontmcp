/** How much work the check of an action's input, and of its answer, may take, and how long its error is. */
import 'reflect-metadata';

import { App, FrontMcpInstance, LogLevel, type CallToolResult, type DirectMcpServer } from '@frontmcp/sdk';

import { SkilledOpenApiPlugin, skilledOpenApiPluginOptionsSchema } from '../index';

const SERVICE_URL = 'https://203.0.113.10/v1';

const labels = { type: 'array', items: { anyOf: [{ type: 'integer' }, { type: 'string', maxLength: 9 }] } };

/** Objects in each other, each with the default `{}`: the input is checked again for each. */
const options = [1, 2, 3, 4].reduce<object>((inner) => ({ type: 'object', default: {}, properties: { inner } }), {
  type: 'integer',
  default: 1,
});

const bundle = {
  schemaVersion: 1,
  bundleId: 'acme:desk',
  version: '1.0.0',
  generatedAt: '2026-09-01T12:00:00.000Z',
  sourceDigest: '0'.repeat(64),
  services: [{ id: 'desk', baseUrl: SERVICE_URL }],
  authBindings: { desk: { kind: 'bearer', vaultRef: 'desk-token' } },
  skills: [
    {
      id: 'labels',
      name: 'labels',
      description: 'Set the labels of a ticket.',
      instructions: '# Labels',
      operationIds: ['setLabels', 'setOptions'],
    },
  ],
  operations: {
    setLabels: {
      operationId: 'setLabels',
      serviceId: 'desk',
      httpMethod: 'POST',
      pathTemplate: '/labels',
      inputSchema: {
        type: 'object',
        properties: { labels },
        required: ['labels'],
        additionalProperties: { type: 'array' },
      },
      outputSchema: { type: 'object', properties: { labels }, additionalProperties: { type: 'array' } },
      mapper: [{ inputKey: 'labels', type: 'body', key: 'labels', required: true }],
      authBindingRef: 'desk',
    },
    setOptions: {
      operationId: 'setOptions',
      serviceId: 'desk',
      httpMethod: 'POST',
      pathTemplate: '/options',
      inputSchema: { type: 'object', properties: { labels, options } },
      outputSchema: { type: 'object' },
      mapper: [
        { inputKey: 'labels', type: 'body', key: 'labels' },
        { inputKey: 'options', type: 'body', key: 'options' },
      ],
      authBindingRef: 'desk',
    },
  },
};

const listOf = (length: number) => Array.from({ length }, (_, index) => index);

describe('maxCheckSteps', () => {
  const realFetch = global.fetch;
  const sent: string[] = [];
  let answered: unknown = {};
  let server: DirectMcpServer;

  beforeAll(async () => {
    global.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(String(init?.body));
      return new Response(JSON.stringify(answered), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    @App({
      name: 'desk',
      plugins: [
        SkilledOpenApiPlugin.init({
          source: { type: 'inline', content: bundle },
          dev: true,
          credentials: { 'desk-token': 'word' },
          maxCheckSteps: 2_000,
        }),
      ],
    })
    class DeskApp {}

    server = await FrontMcpInstance.createDirect({
      info: { name: 'desk', version: '1.0.0' },
      apps: [DeskApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    global.fetch = realFetch;
    await server.dispose();
  });

  beforeEach(() => {
    sent.length = 0;
    answered = {};
  });

  const setLabels = (input: unknown): Promise<CallToolResult> =>
    server.callTool('execute_action', { actionId: 'setLabels', input });
  const textOf = ({ content }: CallToolResult) =>
    content.map((block) => (block.type === 'text' ? block.text : '')).join();

  it('refuses an input that takes more steps to check, and sends nothing', async () => {
    const result = await setLabels({ labels: listOf(200) });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('labels: too much work to check: it can take more than 2000 steps');
    expect(sent).toEqual([]);
  });

  it('checks an input again for the defaults in defaults, up to four times the limit in all', async () => {
    const setOptions = (input: unknown) => server.callTool('execute_action', { actionId: 'setOptions', input });

    expect((await setOptions({ labels: [1] })).isError).not.toBe(true);
    expect(sent).toEqual([JSON.stringify({ labels: [1], options: { inner: { inner: { inner: { inner: 1 } } } } })]);

    const result = await setOptions({ labels: listOf(60) });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('which together can take more than 8000 steps');
    expect(sent).toHaveLength(1);
  });

  it('sends an input that takes fewer', async () => {
    const result = await setLabels({ labels: [1, 'urgent'] });

    expect(result.isError).not.toBe(true);
    expect(sent).toEqual([JSON.stringify({ labels: [1, 'urgent'] })]);
  });

  it('fails an action whose answer takes more, and says that the request was sent', async () => {
    answered = { labels: listOf(200) };
    const result = await setLabels({ labels: [1] });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(
      'the request was sent, and the API answered it, but the answer was not checked and is left out: ' +
        'labels: too much work to check: it can take more than 2000 steps',
    );
    expect(result.structuredContent).toMatchObject({ ok: false, status: 200 });
    expect(sent).toHaveLength(1);
  });

  it('shortens the place and the text of a problem in the error of an input, and in that of an answer', async () => {
    const shown = new RegExp(`x{500}\\.\\.\\.: Invalid input: expected array, received string`);
    const refused = await setLabels({ labels: [1], ['x'.repeat(2_000)]: 'a' });
    answered = { ['x'.repeat(2_000)]: 'a' };
    const broken = await setLabels({ labels: [1] });

    for (const result of [refused, broken]) {
      expect(result.isError).toBe(true);
      expect(textOf(result)).toMatch(shown);
      expect(textOf(result).length).toBeLessThan(1_000);
    }
  });

  it('is a whole number up to 10,000,000, and 800,000 by default', () => {
    const parse = (maxCheckSteps?: number) =>
      skilledOpenApiPluginOptionsSchema.safeParse({
        source: { type: 'inline', content: bundle },
        ...(maxCheckSteps === undefined ? {} : { maxCheckSteps }),
      });

    expect(parse().data?.maxCheckSteps).toBe(800_000);
    expect(parse(10_000_000).data?.maxCheckSteps).toBe(10_000_000);
    for (const refused of [0, 1.5, 10_000_001]) expect(parse(refused).success).toBe(false);
  });
});
