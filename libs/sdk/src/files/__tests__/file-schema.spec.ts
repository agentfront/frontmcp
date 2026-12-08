import { toJSONSchema, z } from '@frontmcp/lazy-zod';

import {
  collectFileArguments,
  fileArgumentProblemsOf,
  passesOutOfBandFiles,
  withFileTransfersRedacted,
} from '../file-arguments';
import { fileInput } from '../file-input';
import { fileInputJsonSchema, hasFileArguments, withCanonicalFileSchemas } from '../file-schema';

const CANONICAL_PROPERTIES = {
  id: { type: 'string', minLength: 1, maxLength: 128 },
  name: { type: 'string' },
  mimeType: { type: 'string' },
  size: { type: 'integer', minimum: 0 },
  digest: {
    type: 'object',
    properties: { algorithm: { const: 'sha-256' }, value: { type: 'string' } },
    required: ['algorithm', 'value'],
  },
  data: { type: 'string' },
};

function listed(shape: Record<string, z.ZodType>) {
  return withCanonicalFileSchemas(toJSONSchema(z.object(shape), { io: 'input', unrepresentable: 'any' })) as {
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };
}

describe('fileInput()', () => {
  it('lists the exact FileInput shape the extension defines, marked with x-mcp-file', () => {
    const schema = listed({ file: fileInput({ accept: ['application/pdf'], maxSize: 1024, description: 'A PDF' }) });

    expect(schema.properties['file']).toEqual({
      type: 'object',
      description: 'A PDF',
      'x-mcp-file': { accept: ['application/pdf'], maxSize: 1024 },
      properties: CANONICAL_PROPERTIES,
      required: ['id', 'mimeType', 'size'],
    });
  });

  it('requires the digest when asked, in the listed schema and the parse', () => {
    const file = fileInput({ digest: 'required' });

    expect(listed({ file }).properties['file']['required']).toEqual(['id', 'mimeType', 'size', 'digest']);
    expect(file.safeParse({ id: 'f', mimeType: 'text/plain', size: 1 }).success).toBe(false);
  });

  it('keeps x-mcp-file on optional, nullable and array file arguments, never on the root', () => {
    const schema = listed({
      one: fileInput().optional(),
      maybe: fileInput().nullable(),
      many: z.array(fileInput()),
    });

    expect(schema.required).toEqual(['maybe', 'many']);
    expect(schema.properties['one']['x-mcp-file']).toEqual({});
    expect((schema.properties['maybe']['anyOf'] as Array<Record<string, unknown>>)[0]['x-mcp-file']).toEqual({});
    expect((schema.properties['many']['items'] as Record<string, unknown>)['x-mcp-file']).toEqual({});
    expect('x-mcp-file' in schema).toBe(false);
  });

  it('refuses a maxSize that is not a byte count', () => {
    expect(() => fileInput({ maxSize: -1 })).toThrow(TypeError);
    expect(() => fileInputJsonSchema({ maxSize: 1.5 })).toThrow(TypeError);
  });

  it('gives a Standard Schema tool the same JSON Schema', () => {
    expect(fileInputJsonSchema({ maxSize: 10 })).toEqual(
      listed({ file: fileInput({ maxSize: 10 }) }).properties['file'],
    );
  });
});

describe('collectFileArguments()', () => {
  const schema = listed({
    title: z.string(),
    file: fileInput({ accept: ['text/csv'] }),
    many: z.array(fileInput()),
    maybe: fileInput().nullable(),
    nested: z.object({ attachment: fileInput({ digest: 'required' }) }),
  });
  const input = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    mimeType: 'text/plain',
    size: 1,
    ...extra,
  });

  it('finds files where the schema marks them: properties, arrays, union branches and nested objects', () => {
    const found = collectFileArguments(schema, {
      title: 'x',
      file: input('a'),
      many: [input('b'), input('c')],
      maybe: input('d'),
      nested: { attachment: input('e') },
    });

    expect(found.map((file) => [file.path, (file.value as { id: string }).id])).toEqual([
      ['file', 'a'],
      ['many[0]', 'b'],
      ['many[1]', 'c'],
      ['maybe', 'd'],
      ['nested.attachment', 'e'],
    ]);
    expect(found[0].descriptor).toEqual({ accept: ['text/csv'] });
    expect(found[4].requiresDigest).toBe(true);
  });

  it('skips absent and null file arguments', () => {
    expect(collectFileArguments(schema, { title: 'x', many: [], maybe: null })).toEqual([]);
  });

  it('tells out-of-band files from inline and empty ones', () => {
    expect(passesOutOfBandFiles(schema, { file: input('a', { data: 'QQ==' }) })).toBe(false);
    expect(passesOutOfBandFiles(schema, { file: input('a', { size: 0 }) })).toBe(false);
    expect(passesOutOfBandFiles(schema, { file: input('a') })).toBe(true);
  });

  it('follows a local $ref to a file schema', () => {
    const withRef = {
      type: 'object',
      $defs: { File: fileInputJsonSchema() },
      properties: { file: { $ref: '#/$defs/File' } },
    };

    expect(collectFileArguments(withRef, { file: input('a') })).toHaveLength(1);
  });
});

describe('fileArgumentProblemsOf()', () => {
  it('refuses x-mcp-file on the root and warns about root keywords that hide files', () => {
    expect(fileArgumentProblemsOf(fileInputJsonSchema()).error).toContain('root');
    const warned = fileArgumentProblemsOf({ type: 'object', oneOf: [], properties: { file: fileInputJsonSchema() } });
    expect(warned.warnings).toEqual([expect.stringContaining('"oneOf"')]);
    expect(fileArgumentProblemsOf({ type: 'object', oneOf: [] })).toEqual({ warnings: [] });
  });

  it('leaves a schema without file arguments as it is', () => {
    const schema = { type: 'object', properties: { a: { type: 'string' } } };

    expect(hasFileArguments(schema)).toBe(false);
    expect(withCanonicalFileSchemas(schema)).toBe(schema);
  });
});

describe('withFileTransfersRedacted()', () => {
  it('redacts inline file data and download targets, and nothing else', () => {
    const redacted = withFileTransfersRedacted({
      title: 'keep',
      data: 'not a file',
      files: [{ id: 'f', mimeType: 'text/plain', size: 3, data: 'YWJj' }],
      _meta: { 'io.modelcontextprotocol/files': { downloads: [{ url: 'https://storage/x?sig=1' }] } },
    });

    expect(redacted).toEqual({
      title: 'keep',
      data: 'not a file',
      files: [{ id: 'f', mimeType: 'text/plain', size: 3, data: '[REDACTED]' }],
      _meta: { 'io.modelcontextprotocol/files': '[REDACTED]' },
    });
  });
});
