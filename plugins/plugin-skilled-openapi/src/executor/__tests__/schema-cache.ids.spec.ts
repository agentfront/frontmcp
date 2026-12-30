/** The Zod schemas of operations whose JSON Schemas have an `id` are in no global registry: bundles are read again. */
import { z } from '@frontmcp/lazy-zod';

import { getCompiledOpSchemas } from '../schema-cache';

it('keeps no schema with an id in the global registry', () => {
  getCompiledOpSchemas({
    inputSchema: { id: 'ticket', type: 'object' },
    outputSchema: { id: 'answer', type: 'object' },
  });

  const { _idmap } = z.globalRegistry as unknown as { _idmap: Map<string, unknown> };
  expect([..._idmap.keys()]).toEqual([]);
});
