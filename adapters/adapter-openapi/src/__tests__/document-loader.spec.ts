import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { externalRefs, loadDocument, loadDocumentFromFile, withLoadDefaults } from '../document-loader';

const REF = 'pet.json';
const document = {
  openapi: '3.0.3',
  info: { title: 'Pets', version: '1.0.0' },
  servers: [{ url: 'https://pets.example.com' }],
  paths: {
    '/pet': {
      get: {
        operationId: 'getPet',
        responses: { '200': { description: 'ok', content: { 'application/json': { schema: { $ref: REF } } } } },
      },
    },
  },
};

describe('the loader of OpenAPI documents', () => {
  it('validates and resolves a document, follows no redirect and reads no other document by default', () => {
    expect(withLoadDefaults()).toEqual({
      validate: true,
      dereference: true,
      followRedirects: false,
      refResolution: { allowedProtocols: [] },
    });
  });

  it('keeps the options a caller sets, and gives the default for one set to undefined', () => {
    const refResolution = { allowedProtocols: ['https'], allowedHosts: ['schemas.example.com'] };

    expect(withLoadDefaults({ timeout: 5, followRedirects: true, refResolution, validate: undefined })).toEqual({
      timeout: 5,
      validate: true,
      dereference: true,
      followRedirects: true,
      refResolution,
    });
    expect(withLoadDefaults({ refResolution: undefined }).refResolution).toEqual({ allowedProtocols: [] });
  });

  it('reads another document only over a protocol that the caller names', () => {
    const protocolsWith = (refResolution: object) => withLoadDefaults({ refResolution }).refResolution;

    expect(protocolsWith({ allowInternalIPs: true })).toEqual({ allowedProtocols: [], allowInternalIPs: true });
    expect(protocolsWith({ allowedHosts: ['a.example'], allowedProtocols: undefined })).toEqual({
      allowedProtocols: [],
      allowedHosts: ['a.example'],
    });
  });

  it('leaves a $ref to another document as it is, for an object and for a file', async () => {
    const folder = mkdtempSync(path.join(tmpdir(), 'document-loader-'));
    try {
      const file = path.join(folder, 'openapi.json');
      writeFileSync(file, JSON.stringify(document));
      writeFileSync(path.join(folder, REF), '{"type":"object"}');

      for (const generator of [await loadDocument(document), await loadDocumentFromFile(file)]) {
        await generator.generateTools();
        expect(externalRefs(generator.getDocument())).toEqual([REF]);
      }
      const reading = await loadDocumentFromFile(file, { refResolution: { allowedProtocols: ['file'] } });
      await reading.generateTools();
      expect(externalRefs(reading.getDocument())).toEqual([]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('lists the URL of a $ref as messages show it', () => {
    expect(externalRefs({ $ref: 'https://name:word@schemas.example.com/pet.json#/Pet' })).toEqual([
      'https://schemas.example.com/pet.json#/Pet',
    ]);
  });

  it('lists each $ref that points outside a document once, and none that points inside', () => {
    const cyclic: Record<string, unknown> = { a: { $ref: '#/a' }, b: [{ $ref: 'x.json' }, { $ref: 'x.json#/y' }] };
    cyclic['self'] = cyclic;
    cyclic['c'] = { $ref: 'x.json' };

    expect(externalRefs(cyclic).sort()).toEqual(['x.json', 'x.json#/y']);
  });

  it('reads the $refs of schemas, and not those in their data', () => {
    const data = { $ref: 'data.json' };
    const named = { default: { $ref: 'a.json' }, enum: { items: { $ref: 'b.json' } } };
    const schema = { properties: named, example: data, examples: [data], default: data, enum: [data], const: data };
    // One object as a schema and as the map of a schema's properties
    const shared = { const: { $ref: 'c.json' } };
    const both = { not: shared, properties: shared };

    expect(externalRefs([schema, both], { areSchemas: true }).sort()).toEqual(['a.json', 'b.json', 'c.json']);
    expect(externalRefs([both, schema], { areSchemas: true }).sort()).toEqual(['a.json', 'b.json', 'c.json']);
    expect(externalRefs({ $defs: { $defs: { $ref: 'd.json' } } }, { areSchemas: true })).toEqual(['d.json']);
  });
});
