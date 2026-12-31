/** A Zod schema that is read from a JSON Schema with an `id` goes with what it was read for: no global registry has it. */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { outputSchemaMismatch } from '../../answer/answer-budget';
import { validateElicitationContent } from '../../elicitation/helpers/validate-elicitation-content';
import { buildEsmToolRecord } from '../../esm-loader/factories/esm-record-builders';

const schemaWith = (id: string) => ({
  id,
  type: 'object' as const,
  properties: { total: { type: 'number' as const, id: `${id}-total` } },
  required: ['total'],
});

const ids = () => [...(z.globalRegistry as unknown as { _idmap: Map<string, unknown> })._idmap.keys()];

describe('schemas with an id', () => {
  it('of an answer that is checked are in no global registry', async () => {
    expect(await outputSchemaMismatch(schemaWith('answer'), { total: 'three' })).toBeDefined();
    expect(ids()).toEqual([]);
  });

  it('of a question are in no global registry', () => {
    expect(validateElicitationContent({ total: 'three' }, schemaWith('question')).success).toBe(false);
    expect(ids()).toEqual([]);
  });

  it("of a package's tool are in no global registry", () => {
    const tool = { name: 'sum', inputSchema: schemaWith('package'), execute: async () => ({ content: [] }) };

    expect(buildEsmToolRecord(tool as never)).toBeDefined();
    expect(ids()).toEqual([]);
  });
});
