/**
 * A body that is one list, text or number is sent as that value, in the media type of a text; a body the adapter sends as
 * JSON though the document says otherwise is named at startup.
 */
import OpenapiAdapter from '../openapi.adapter';
import type { OpenApiAdapterOptions } from '../openapi.types';
import { createMockLogger } from './fixtures';

const text = { type: 'string' };
const form = { type: 'object', properties: { name: text } };

async function start(mediaType: string, schema: object, options: Partial<OpenApiAdapterOptions> = {}) {
  const logger = createMockLogger();
  const requestBody = { required: true, content: { [mediaType]: { schema } } };
  const adapter = new OpenapiAdapter({
    name: 'shop',
    baseUrl: 'https://api.example.com',
    logger,
    spec: {
      openapi: '3.0.3',
      info: { title: 'Shop', version: '1.0.0' },
      paths: {
        '/items': { put: { operationId: 'putItems', requestBody, responses: { '200': { description: 'ok' } } } },
      },
    },
    ...options,
  } as unknown as OpenApiAdapterOptions);
  const [tool] = (await adapter.fetch()).tools ?? [];
  const call = (tool as unknown as () => (input: object, context: object) => Promise<unknown>)();
  return {
    warnings: logger.warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('application/json')),
    /** The media type and the text of the body a call sends. */
    sent: async (input: object) => {
      const fetched = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
      try {
        await call(input, { context: { authInfo: {} } });
        const request = fetched.mock.calls[0][1];
        return [(request?.headers as Headers).get('content-type'), request?.body];
      } finally {
        fetched.mockRestore();
      }
    },
  };
}

describe('a body that is one value', () => {
  it.each([
    ['a list', 'application/json', { type: 'array', items: text }, ['a', 'b'], 'application/json', '["a","b"]'],
    ['an empty list', 'application/json', { type: 'array', items: text }, [], 'application/json', '[]'],
    ['a text in JSON', 'application/json', text, 'hi', 'application/json', '"hi"'],
    ['a number', 'application/json', { type: 'integer' }, 0, 'application/json', '0'],
    ['a text', 'text/plain', text, 'hi "you"', 'text/plain', 'hi "you"'],
    ['XML', 'application/xml', text, '<a/>', 'application/xml', '<a/>'],
    ['an object', 'application/json', { type: 'object' }, { body: 1 }, 'application/json', '{"body":1}'],
  ])('is sent as it is: %s', async (_case, mediaType, schema, body, type, expected) => {
    const { sent, warnings } = await start(mediaType, schema);

    expect(await sent({ body })).toEqual([type, expected]);
    expect(warnings).toEqual([]);
  });

  it('is sent as a field where the document names one `body`', async () => {
    const { sent } = await start('application/json', { type: 'object', properties: { body: text } });

    expect(await sent({ body: 'hi' })).toEqual(['application/json', '{"body":"hi"}']);
  });

  it('is what bodyMapper made of it, given to it as before', async () => {
    const list = { type: 'array', items: text };
    const mappers: [NonNullable<OpenApiAdapterOptions['bodyMapper']>, string][] = [
      [(_ctx, body) => body, '["a"]'],
      [(_ctx, body) => body['body'] as Record<string, unknown>, '["a"]'],
      [(_ctx, body) => ({ ...body, tenant: 'acme' }), '{"body":["a"],"tenant":"acme"}'],
    ];
    for (const [bodyMapper, expected] of mappers) {
      const { sent } = await start('application/json', list, { bodyMapper });
      expect(await sent({ body: ['a'] })).toEqual(['application/json', expected]);
    }
  });

  it('stays a field where the server fills a part of the body, which a list or a text does not have', async () => {
    const { sent } = await start(
      'application/json',
      { description: 'Any item' },
      {
        inputTransforms: { global: [{ inputKey: 'tenant', inject: () => 'acme' }] },
      },
    );

    for (const body of ['tenant=other', [{ tenant: 'other' }]]) {
      expect(await sent({ body })).toEqual(['application/json', JSON.stringify({ body })]);
    }
  });

  it('is JSON where a header of the options says so', async () => {
    const { sent } = await start('text/plain', text, { additionalHeaders: { 'Content-Type': 'application/json' } });

    expect(await sent({ body: 'hi' })).toEqual(['application/json', '"hi"']);
  });
});

describe('a body in a media type the adapter does not write', () => {
  it.each([
    ['application/x-www-form-urlencoded', form],
    ['multipart/form-data', form],
    ['application/merge-patch+json', form],
    ['image/png', { type: 'string', format: 'binary' }],
  ])('is named at startup: %s', async (mediaType, schema) => {
    const { warnings, sent } = await start(mediaType, schema);

    expect(warnings).toEqual([expect.stringContaining(`(PUT /items: ${mediaType})`)]);
    const input = schema === form ? { name: 'a' } : { body: 'a' };
    expect(await sent(input)).toEqual(['application/json', JSON.stringify(input)]);
  });

  it('is not named where an option can set its JSON type', async () => {
    const { warnings } = await start('application/merge-patch+json', form, {
      additionalHeaders: { 'content-type': 'application/merge-patch+json' },
    });

    expect(warnings).toEqual([]);
  });
});
