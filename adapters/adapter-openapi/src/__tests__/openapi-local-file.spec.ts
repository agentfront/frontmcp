/**
 * `url` takes a local file, as its JSDoc says: an absolute path, a path relative to the working directory, or a
 * `file:` URL. External `$ref`s, which the default `refResolution` leaves unresolved, are named in one warning.
 * A YAML document can use merge keys, and from OpenAPI 3.1 on the text beside a `$ref` describes the input.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { FrontMcpToolTokens } from '@frontmcp/sdk';

import OpenapiAdapter, { specFilePath } from '../openapi.adapter';
import { createMockLogger } from './fixtures';

function petsSpec(schema: object) {
  return {
    openapi: '3.0.0',
    info: { title: 'Pets', version: '1.0.0' },
    paths: {
      '/pets': {
        get: {
          operationId: 'listPets',
          responses: { '200': { description: 'Pets', content: { 'application/json': { schema } } } },
        },
      },
    },
  };
}

describe('OpenapiAdapter — a spec from a local file', () => {
  let dir: string;
  let specFile: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-openapi-file-'));
    specFile = path.join(dir, 'openapi.json');
    await writeFile(specFile, JSON.stringify(petsSpec({ type: 'array', items: { type: 'string' } })));
    await writeFile(path.join(dir, 'pets.json'), JSON.stringify(petsSpec({ $ref: './pet.schema.json' })));
    await writeFile(
      path.join(dir, 'pet.schema.json'),
      JSON.stringify({ type: 'object', properties: { petName: { type: 'string' } } }),
    );
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function toolNames(url: string, extra: Record<string, unknown> = {}) {
    const logger = createMockLogger();
    const adapter = new OpenapiAdapter({
      name: 'local-file',
      baseUrl: 'https://api.example.com',
      url,
      logger,
      ...extra,
    } as never);
    const { tools } = await adapter.fetch();
    return { names: (tools ?? []).map((tool) => (tool as { name?: string }).name ?? String(tool)), logger };
  }

  it.each([
    ['an absolute path', () => specFile],
    ['a path relative to the working directory', () => `./${path.relative(process.cwd(), specFile)}`],
    ['a file: URL', () => pathToFileURL(specFile).href],
  ])('reads %s', async (_label, url) => {
    const { names } = await toolNames(url());
    expect(names).toHaveLength(1);
  });

  it('tells a local file from a URL', () => {
    expect(specFilePath('https://api.example.com/openapi.json')).toBeUndefined();
    expect(specFilePath('./openapi.yaml')).toBe('./openapi.yaml');
    expect(specFilePath('C:\\specs\\openapi.json')).toBe('C:\\specs\\openapi.json');
    expect(specFilePath('file:///C:/specs/open%20api.json')).toBe('C:/specs/open api.json');
    expect(specFilePath('file:///srv/openapi.json')).toBe('/srv/openapi.json');
  });

  it('refuses polling a local file', () => {
    expect(
      () =>
        new OpenapiAdapter({
          name: 'local-file',
          baseUrl: 'https://api.example.com',
          url: specFile,
          polling: { enabled: true },
        } as never),
    ).toThrow('Polling requires an http(s) url, not a local file.');
  });

  it.each([{}, { loadOptions: { refResolution: { allowInternalIPs: true } } }])(
    'warns once that external $refs stay unresolved without a protocol for them: %j',
    async (options) => {
      const { logger } = await toolNames(path.join(dir, 'pets.json'), options);

      const warnings = logger.warn.mock.calls.map(([message]) => String(message));
      const unresolved = warnings.filter((message) => message.includes('external $refs stay unresolved'));
      expect(unresolved).toHaveLength(1);
      expect(unresolved[0]).toContain('./pet.schema.json');
      expect(unresolved[0]).toContain('loadOptions.refResolution');
    },
  );

  it("resolves a $ref next to the file with refResolution: { allowedProtocols: ['file'] }, without the warning", async () => {
    const logger = createMockLogger();
    const adapter = new OpenapiAdapter({
      name: 'local-file',
      baseUrl: 'https://api.example.com',
      url: path.join(dir, 'pets.json'),
      logger,
      loadOptions: { refResolution: { allowedProtocols: ['file'] } },
    } as never);

    await adapter.fetch();

    expect(JSON.stringify(adapter['generator']?.getDocument())).toContain('petName');
    expect(logger.warn.mock.calls.map(([message]) => String(message)).join('\n')).not.toContain('unresolved');
  });

  it('reads a schema that contains itself in an API over several files', async () => {
    const folder = { $ref: '#/components/schemas/Folder' };
    const url = path.join(dir, 'folders.json');
    const spec = {
      ...petsSpec({ ...folder, description: 'The top folder' }),
      components: {
        schemas: {
          Folder: {
            type: 'object',
            properties: {
              pet: { $ref: './pet.schema.json' },
              next: folder,
              parent: { ...folder, properties: { note: { type: 'string' } } },
            },
          },
        },
      },
    };
    await writeFile(url, JSON.stringify(spec));

    const { names } = await toolNames(url, { loadOptions: { refResolution: { allowedProtocols: ['file'] } } });
    expect(names).toHaveLength(1);
  });
});

describe('OpenapiAdapter — a YAML document from a local file', () => {
  const orders = (version: string, properties: string) => `openapi: ${version}
info: { title: Orders, version: '1.0.0' }
x-audit: &audit
  reason: { type: string }
  changedBy: { type: string }
components:
  schemas:
    Address: { type: object, description: An address, properties: { city: { type: string } } }
paths:
  /orders:
    post:
      operationId: createOrder
      requestBody:
        content:
          application/json:
            schema: { type: object, properties: { ${properties} } }
      responses: { '200': { description: ok } }
`;

  /** The inputs of the one tool the adapter makes of `text`. */
  async function inputsOf(text: string) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-openapi-yaml-'));
    try {
      const url = path.join(dir, 'openapi.yaml');
      await writeFile(url, text);
      const adapter = new OpenapiAdapter({
        name: 'yaml-file',
        baseUrl: 'https://api.example.com',
        url,
        logger: createMockLogger(),
      } as never);
      const { tools = [] } = await adapter.fetch();
      expect(tools).toHaveLength(1);
      return (tools[0] as unknown as Record<symbol, { rawInputSchema: { properties: Record<string, object> } }>)[
        FrontMcpToolTokens.metadata
      ].rawInputSchema.properties;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('adds the fields of a merge key to the inputs', async () => {
    const inputs = await inputsOf(orders('3.0.3', '<<: *audit, name: { type: string }'));
    expect(Object.keys(inputs)).toEqual(['reason', 'changedBy', 'name']);
  });

  it.each([
    ['3.0.3', 'An address'],
    ['3.1.0', 'Where to send the invoice'],
  ])('describes an input with a text beside its $ref in OpenAPI %s as "%s"', async (version, description) => {
    const billing = `{ $ref: '#/components/schemas/Address', description: Where to send the invoice }`;
    const inputs = await inputsOf(orders(version, `billing: ${billing}`));
    expect(inputs['billing']).toMatchObject({ description, properties: { city: { type: 'string' } } });
  });
});
