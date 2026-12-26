/** A tool sends its body in the media type of the operation, whoever writes it: the caller or a `bodyMapper`. */

import type { OAS31 } from 'openapi-spec';

import { App, FrontMcpInstance, LogLevel } from '@frontmcp/sdk';

import OpenapiAdapter, { type OpenApiAdapterOptions } from '../index';
import { formOf, startEchoApi, type EchoApi, type ReceivedRequest } from './echo-api.fixture';
import { documentOf } from './operation.fixture';

const NOTE = { type: 'object', properties: { title: {}, tags: {}, extra: {} } };

type Answer = Awaited<ReturnType<Awaited<ReturnType<typeof FrontMcpInstance.createDirect>>['callTool']>>;

interface Body {
  method?: string;
  mediaType: string;
  /** `null` for a media type that names no schema. */
  schema?: object | null;
  encoding?: object;
  required?: boolean;
}

describe('the body of a request', () => {
  let api: EchoApi;

  beforeAll(async () => {
    api = await startEchoApi();
  });
  beforeEach(() => {
    api.received.length = 0;
  });
  afterAll(() => api.close());

  /** Calls the operation with the body, and returns the answer and the request the API got. */
  async function call(
    { method, mediaType, schema = NOTE, encoding, required = false }: Body,
    input: Record<string, unknown>,
    options: Partial<OpenApiAdapterOptions> = {},
    parameters: object[] = [],
  ): Promise<{ answer: Answer; sent: ReceivedRequest }> {
    const requestBody = { required, content: { [mediaType]: { ...(schema && { schema }), encoding } } };
    const spec = documentOf({ method, parameters, requestBody });

    @App({
      id: 'notes',
      name: 'Notes',
      adapters: [
        OpenapiAdapter.init({
          name: 'notes',
          baseUrl: api.url,
          spec: spec as OAS31.OpenAPIObject,
          ...options,
        } as OpenApiAdapterOptions),
      ],
    })
    class NotesApp {}

    const server = await FrontMcpInstance.createDirect({
      info: { name: 'openapi-request-bodies', version: '1.0.0' },
      apps: [NotesApp],
      logging: { level: LogLevel.Off },
    });
    try {
      const answer = await server.callTool('op', input);
      return { answer, sent: api.received[0] };
    } finally {
      await server.dispose();
    }
  }

  it.each<[string, Body, Record<string, unknown>, string, string]>([
    ['JSON', { mediaType: 'application/json' }, { title: 'a b' }, 'application/json', '{"title":"a b"}'],
    [
      'a JSON type of its own',
      { mediaType: 'application/vnd.note+json' },
      { title: 'a' },
      'application/vnd.note+json',
      '{"title":"a"}',
    ],
    [
      'JSON with parameters',
      { mediaType: 'application/json; charset=utf-8' },
      { title: 'a' },
      'application/json; charset=utf-8',
      '{"title":"a"}',
    ],
    ['a null property', { mediaType: 'application/json' }, { title: null }, 'application/json', '{"title":null}'],
    [
      'a list',
      { mediaType: 'application/json', schema: { type: 'array', items: {} } },
      { body: [1, 2] },
      'application/json',
      '[1,2]',
    ],
    ...['application/jsonl', 'application/x-ndjson', 'application/json-seq'].map<
      [string, Body, Record<string, unknown>, string, string]
    >((mediaType) => [
      `a list with one JSON text for each item (${mediaType})`,
      { mediaType, schema: { type: 'array', items: {} } },
      { body: [{ id: 1 }, 'a\nb', null] },
      mediaType,
      ['{"id":1}', '"a\\nb"', 'null']
        .map((text) => (mediaType === 'application/json-seq' ? `\u001e${text}\n` : `${text}\n`))
        .join(''),
    ]),
    ['a text', { mediaType: 'text/plain', schema: { type: 'string' } }, { body: 'a b' }, 'text/plain', 'a b'],
    [
      'any JSON value for a type without a schema',
      { mediaType: 'application/json', schema: null },
      { body: { tags: ['x'] } },
      'application/json',
      '{"tags":["x"]}',
    ],
    [
      'a form for a form type without a schema',
      { mediaType: 'application/x-www-form-urlencoded', schema: null },
      { body: { tags: ['x', 'y'] } },
      'application/x-www-form-urlencoded',
      'tags=x&tags=y',
    ],
    [
      'a form',
      { mediaType: 'application/x-www-form-urlencoded' },
      { title: 'a b&c=d', tags: ['x', 'y'], extra: null },
      'application/x-www-form-urlencoded',
      'title=a+b%26c%3Dd&tags=x&tags=y',
    ],
    [
      'a form with a pair for each item of a list, an object as its JSON text',
      { mediaType: 'application/x-www-form-urlencoded' },
      { tags: [{ id: 1, name: 'a&b' }, ['x'], 'c d'] },
      'application/x-www-form-urlencoded',
      'tags=%7B%22id%22%3A1%2C%22name%22%3A%22a%26b%22%7D&tags=%5B%22x%22%5D&tags=c+d',
    ],
    [
      'a form with an encoding',
      { mediaType: 'application/x-www-form-urlencoded', encoding: { extra: { style: 'deepObject', explode: true } } },
      { extra: { size: { gte: 1 } } },
      'application/x-www-form-urlencoded',
      'extra%5Bsize%5D%5Bgte%5D=1',
    ],
    [
      'a required body without properties',
      { mediaType: 'application/json', required: true },
      {},
      'application/json',
      '{}',
    ],
  ])('is sent as %s', async (_case, body, input, contentType, text) => {
    const { answer, sent } = await call(body, input);

    expect(answer.isError).toBeFalsy();
    expect(sent.headers['content-type']).toBe(contentType);
    expect(sent.body.toString()).toBe(text);
  });

  it.each<[string, Body]>([
    ['the input gives none of it', { mediaType: 'application/json' }],
    ['a GET takes none, although it is required', { method: 'get', mediaType: 'application/json', required: true }],
    ['a HEAD takes none, although it is required', { method: 'head', mediaType: 'application/json', required: true }],
  ])('is not sent when %s', async (_case, body) => {
    const bodyMapper = jest.fn();
    const { answer, sent } = await call(body, {}, { bodyMapper });

    expect(answer.isError).toBeFalsy();
    expect(sent.headers['content-type']).toBeUndefined();
    expect(sent.body).toHaveLength(0);
    expect(bodyMapper).not.toHaveBeenCalled();
  });

  describe('of an operation that declares a range of media types', () => {
    const TEXT = { type: 'string' };
    const BYTES = { type: 'string', format: 'binary' };

    it.each<[string, string, object, unknown, string, string]>([
      ['an object', '*/*', NOTE, { title: 'a' }, 'application/json', '{"title":"a"}'],
      ['an object', 'application/*', NOTE, { title: 'a' }, 'application/json', '{"title":"a"}'],
      ['an object', 'application/*+json; v=1', NOTE, { title: 'a' }, 'application/json', '{"title":"a"}'],
      ['a list', '*/*', { type: 'array', items: {} }, { body: [1, 2] }, 'application/json', '[1,2]'],
      ['a number', '*/*', { type: 'number' }, { body: 5 }, 'application/json', '5'],
      ['a null', '*/*', {}, { body: null }, 'application/json', 'null'],
      ['a text', '*/*', TEXT, { body: 'a b' }, 'text/plain', 'a b'],
      ['a text', 'text/*', TEXT, { body: 'a b' }, 'text/plain', 'a b'],
      ['a text', 'application/*', TEXT, { body: 'a b' }, 'application/json', '"a b"'],
      ['a text', 'image/*', TEXT, { body: '<svg/>' }, 'application/octet-stream', '<svg/>'],
      ['an object', 'image/*', NOTE, { title: 'a' }, 'application/json', '{"title":"a"}'],
      ['a text for bytes', '*/*', BYTES, { body: 'a b' }, 'application/octet-stream', 'a b'],
    ])('is sent as one that fits: %s for %s', async (_value, mediaType, schema, input, contentType, text) => {
      const { answer, sent } = await call({ mediaType, schema }, input as Record<string, unknown>);

      expect(answer.isError).toBeFalsy();
      expect(sent.headers['content-type']).toBe(contentType);
      expect(sent.body.toString()).toBe(text);
    });

    it('has the type of the file a bodyMapper returns', async () => {
      const bodyMapper = () => new File(['<svg/>'], 'icon.svg', { type: 'image/svg+xml' });
      const { sent } = await call({ mediaType: 'image/*', schema: BYTES }, { body: 'icon' }, { bodyMapper });

      expect(sent.headers['content-type']).toBe('image/svg+xml');
      expect(sent.body.toString()).toBe('<svg/>');
    });

    it('keeps a content-type of the server', async () => {
      const additionalHeaders = { 'content-type': 'application/merge-patch+json' };
      const { sent } = await call({ mediaType: '*/*' }, { title: 'a' }, { additionalHeaders });

      expect(sent.headers['content-type']).toBe('application/merge-patch+json');
    });
  });

  it('is sent as multipart/form-data, one part for each field', async () => {
    const { sent } = await call(
      { mediaType: 'multipart/form-data', encoding: { tags: {}, extra: { contentType: 'application/json' } } },
      { title: 'a "b"\nc', tags: ['x', 'y'], extra: { a: 1 } },
    );
    const form = await formOf(sent);

    expect(form.getAll('title')).toEqual(['a "b"\r\nc']);
    expect(form.getAll('tags')).toEqual(['x', 'y']);
    expect(form.getAll('extra')).toEqual(['{"a":1}']);
  });

  it('is sent as multipart/form-data, one part for each item of a list', async () => {
    const { sent } = await call({ mediaType: 'multipart/form-data' }, { tags: ['x', { a: 1 }], extra: { a: [1] } });
    const form = await formOf(sent);

    expect(form.getAll('tags')).toEqual(['x', '{"a":1}']);
    expect(form.getAll('extra')).toEqual(['{"a":[1]}']);
  });

  it('is sent as bytes when it is binary', async () => {
    const binary = { mediaType: 'application/octet-stream', schema: { type: 'string', format: 'binary' } };
    const { sent } = await call(binary, { body: 'text' }, { bodyMapper: () => new Uint8Array([0, 255, 10]) });

    expect(sent.headers['content-type']).toBe('application/octet-stream');
    expect([...sent.body]).toEqual([0, 255, 10]);
  });

  describe('with a bodyMapper', () => {
    it('gets the properties, and its result is sent as the operation takes it', async () => {
      const bodyMapper = jest.fn((_ctx, body) => ({ ...body, owner: 'me' }));
      const { sent } = await call({ mediaType: 'application/x-www-form-urlencoded' }, { title: 'a' }, { bodyMapper });

      expect(bodyMapper).toHaveBeenCalledWith(expect.anything(), { title: 'a' });
      expect(sent.headers['content-type']).toBe('application/x-www-form-urlencoded');
      expect(sent.body.toString()).toBe('title=a&owner=me');
    });

    it('can add a file to a multipart body', async () => {
      const file = new File([new Uint8Array([1, 2, 3])], 'note.bin', { type: 'image/png' });
      const { sent } = await call(
        { mediaType: 'multipart/form-data' },
        { title: 'a' },
        { bodyMapper: (_ctx, body) => ({ ...body, extra: file }) },
      );
      const sentFile = (await formOf(sent)).get('extra') as File;

      expect({ name: sentFile.name, type: sentFile.type }).toEqual({ name: 'note.bin', type: 'image/png' });
      expect([...new Uint8Array(await sentFile.arrayBuffer())]).toEqual([1, 2, 3]);
    });

    it.each<[string, object | undefined]>([
      ['', undefined],
      [' with an encoding', { extra: { contentType: 'text/plain' } }],
      [' with a style', { extra: { style: 'form', explode: true } }],
    ])('can add a list of files to a multipart body%s, one part for each', async (_case, encoding) => {
      const files = [new File(['one'], '1.txt', { type: 'text/csv' }), new Uint8Array([50]), new Blob(['three'])];
      const { sent } = await call(
        { mediaType: 'multipart/form-data', encoding },
        { title: 'a' },
        { bodyMapper: (_ctx, body) => ({ ...body, extra: files }) },
      );
      const form = await formOf(sent);
      const sentFiles = form.getAll('extra') as File[];

      expect(form.get('title')).toBe('a');
      expect(await Promise.all(sentFiles.map((file) => file.text()))).toEqual(['one', '2', 'three']);
      expect([sentFiles[0].name, sentFiles[0].type]).toEqual(['1.txt', 'text/csv']);
    });

    it.each([{}, { style: 'form' }])('sends the headers an encoding with %j gives a list of files', async (style) => {
      const headers = { 'x-part': { schema: { const: 'raw' } } };
      const { sent } = await call(
        { mediaType: 'multipart/form-data', encoding: { extra: { ...style, headers } } },
        { title: 'a' },
        { bodyMapper: () => ({ extra: [new Blob(['one']), new Blob(['two'])] }) },
      );

      expect(sent.body.toString().match(/^x-part: raw\r$/gim) ?? []).toHaveLength(2);
    });

    it.each<[string, () => unknown]>([
      ['an ArrayBuffer', () => new Uint8Array([1, 2, 3]).buffer],
      ['a DataView', () => new DataView(new Uint8Array([0, 1, 2, 3, 0]).buffer, 1, 3)],
    ])('can add the bytes of %s to a multipart body', async (_case, bytes) => {
      const { sent } = await call(
        { mediaType: 'multipart/form-data' },
        { title: 'a' },
        { bodyMapper: () => ({ extra: bytes(), tags: [bytes()] }) },
      );
      const form = await formOf(sent);

      for (const name of ['extra', 'tags']) {
        expect([...new Uint8Array(await (form.get(name) as File).arrayBuffer())]).toEqual([1, 2, 3]);
      }
    });

    it.each(['application/x-www-form-urlencoded', 'multipart/form-data'])(
      'writes a date and a URL of a field as their texts in %s',
      async (mediaType) => {
        const fields = { title: new Date(0), extra: new URL('https://example.com/a') };
        const { sent } = await call({ mediaType }, { title: 'a' }, { bodyMapper: () => fields });

        expect(Object.fromEntries(await formOf(sent))).toEqual({
          title: '1970-01-01T00:00:00.000Z',
          extra: 'https://example.com/a',
        });
      },
    );

    it.each([
      ['text/csv', 'text/csv'],
      ['*/*', 'application/octet-stream'],
    ])('can return the bytes of a body declared as a text in %s', async (mediaType, contentType) => {
      const bodyMapper = () => new Uint8Array([0, 255, 10]);
      const { sent } = await call({ mediaType, schema: { type: 'string' } }, { body: 'a' }, { bodyMapper });

      expect(sent.headers['content-type']).toBe(contentType);
      expect([...sent.body]).toEqual([0, 255, 10]);
    });

    it('can return a form it has written itself', async () => {
      const query = new URLSearchParams([
        ['title', 'a b&c'],
        ['title', 'd'],
      ]);
      const form = new FormData();
      form.append('title', 'a b&c');
      form.append('title', 'd');

      for (const [mediaType, written] of [
        ['application/x-www-form-urlencoded', query],
        ['multipart/form-data', form],
      ] as const) {
        api.received.length = 0;
        const { sent } = await call({ mediaType }, { title: 'a' }, { bodyMapper: () => written });

        expect(sent.headers['content-type']).toContain(mediaType);
        expect((await formOf(sent)).getAll('title')).toEqual(['a b&c', 'd']);
      }
    });

    it.each<[string, string, unknown, string]>([
      ['a FormData', 'application/x-www-form-urlencoded', new FormData(), 'has to be an object'],
      ['a URLSearchParams', 'multipart/form-data', new URLSearchParams('a=b'), 'has to be an object'],
      ['a Blob', 'multipart/form-data', new Blob(['a']), 'has to be an object'],
      ['a Map', 'application/x-www-form-urlencoded', new Map([['title', 'a']]), 'has to be an object'],
      ['a file', 'application/x-www-form-urlencoded', { extra: new Blob(['a']) }, "'extra' cannot be a file"],
      ['a list of files', 'application/x-www-form-urlencoded', { extra: [new Blob(['a'])] }, "'extra' cannot be a"],
    ])('fails the call when it returns %s for %s', async (_case, mediaType, result, problem) => {
      const { answer } = await call({ mediaType }, { title: 'a' }, { bodyMapper: () => result });

      expect(answer).toMatchObject({ isError: true, _meta: { code: 'INVALID_INPUT' } });
      expect(JSON.stringify(answer)).toContain(problem);
      expect(JSON.stringify(answer)).toContain("(operation 'op')");
      expect(api.received).toEqual([]);
    });

    it.each<[string, string]>([
      ['application/json', 'null'],
      ['application/x-www-form-urlencoded', ''],
      ['multipart/form-data', ''],
      ['application/xml', ''],
    ])('sends the null it returns for %s as %j', async (mediaType, text) => {
      const { sent } = await call({ mediaType }, { title: 'a' }, { bodyMapper: () => null });

      expect(sent.headers['content-type']).toBe(text ? mediaType : undefined);
      expect(sent.body.toString()).toBe(text);
    });

    it('gets the list of a body that is one, and is not called without a body', async () => {
      const bodyMapper = jest.fn((_ctx, body: number[]) => [...body, 3]);
      const list = { mediaType: 'application/json', schema: { type: 'array', items: { type: 'number' } } };

      const { sent } = await call(list, { body: [1, 2] }, { bodyMapper });
      expect(sent.body.toString()).toBe('[1,2,3]');

      bodyMapper.mockClear();
      await call(list, {}, { bodyMapper });
      expect(bodyMapper).not.toHaveBeenCalled();
    });
  });

  describe('beside a content-type of the server', () => {
    const contentTypes = (value: string) => ({ additionalHeaders: { 'Content-Type': value } });

    it.each<[string, string, string, string | RegExp]>([
      ['keeps it for JSON', 'application/json', 'application/merge-patch+json', 'application/merge-patch+json'],
      [
        'keeps another form type for a form',
        'application/x-www-form-urlencoded',
        'application/x-www-form-urlencoded;charset=UTF-8',
        'application/x-www-form-urlencoded;charset=UTF-8',
      ],
      [
        'sends a form as one',
        'application/x-www-form-urlencoded',
        'application/json',
        'application/x-www-form-urlencoded',
      ],
      [
        'names the boundary of a multipart body',
        'multipart/form-data',
        'multipart/form-data',
        /^multipart\/form-data; boundary=/,
      ],
    ])('%s', async (_case, mediaType, additional, expected) => {
      const { sent } = await call({ mediaType }, { title: 'a' }, contentTypes(additional));

      expect(sent.headers['content-type']).toEqual(
        typeof expected === 'string' ? expected : expect.stringMatching(expected),
      );
    });
  });

  it.each<[string, Body, number]>([
    ['a text in UTF-8', { mediaType: 'application/json' }, Buffer.byteLength('{"title":"日日日"}')],
    ['a form percent-encoded', { mediaType: 'application/x-www-form-urlencoded' }, 'title='.length + 27],
  ])('is measured as it is sent: %s', async (_case, body, size) => {
    const input = { title: '日日日' };

    expect((await call(body, input, { maxRequestSize: size })).answer.isError).toBeFalsy();
    api.received.length = 0;
    const { answer } = await call(body, input, { maxRequestSize: size - 1 });

    expect(answer.isError).toBe(true);
    expect(JSON.stringify(answer)).toContain(`(${size} bytes) exceeds maximum allowed`);
    expect(api.received).toEqual([]);
  });

  it('is measured with its files and boundaries as multipart/form-data', async () => {
    const bodyMapper = () => ({ title: new Blob([new Uint8Array(2000)]) });
    const { answer } = await call(
      { mediaType: 'multipart/form-data' },
      { title: 'a' },
      { bodyMapper, maxRequestSize: 2000 },
    );

    expect(JSON.stringify(answer)).toMatch(/\(2\d\d\d bytes\) exceeds maximum allowed \(2000 bytes\)/);
    expect(api.received).toEqual([]);
  });

  it.each(['application/x-www-form-urlencoded', 'multipart/form-data'])(
    'is refused as %s when it is no object',
    async (mediaType) => {
      const { answer } = await call({ mediaType, schema: { type: 'array', items: {} } }, { body: ['a'] });

      expect(answer).toMatchObject({
        isError: true,
        content: [{ text: "The body is sent as a form, so it has to be an object (operation 'op')" }],
        _meta: { code: 'INVALID_INPUT' },
      });
      expect(api.received).toEqual([]);
    },
  );

  it.each(['a%0Ab', 'a%22', 'a\ud800'])('has no part named %j, which is read as another name', async (name) => {
    const { answer } = await call(
      { mediaType: 'multipart/form-data', schema: { type: 'object' } },
      { body: { [name]: 'x' } },
    );

    expect(answer).toMatchObject({ isError: true, _meta: { code: 'INVALID_INPUT' } });
    expect(api.received).toEqual([]);
  });
});
