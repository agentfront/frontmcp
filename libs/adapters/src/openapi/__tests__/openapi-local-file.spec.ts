/**
 * `url` takes a local file, as its JSDoc says: an absolute path, a path relative to the working directory, or a
 * `file:` URL. External `$ref`s, which the default `refResolution` leaves unresolved, are named in one warning.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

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

  it('warns once that external $refs stay unresolved under the default refResolution', async () => {
    const { logger } = await toolNames(path.join(dir, 'pets.json'));

    const warnings = logger.warn.mock.calls.map(([message]) => String(message));
    const unresolved = warnings.filter((message) => message.includes('external $refs stay unresolved'));
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toContain('./pet.schema.json');
    expect(unresolved[0]).toContain('loadOptions.refResolution');
  });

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
});
