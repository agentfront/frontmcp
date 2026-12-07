import { type } from 'arktype';

import { z } from '@frontmcp/lazy-zod';

import { AgentInstance } from '../agent.instance';

function parseAgentInput(inputSchema: unknown, args: Record<string, unknown> | undefined) {
  return AgentInstance.prototype.parseInput.call({ inputSchema } as never, { name: 'invoke_trip', arguments: args });
}

describe('AgentInstance.parseInput with a Standard Schema', () => {
  const tripInput = type({ city: 'string >= 2' });

  it('parses an ArkType input', async () => {
    await expect(parseAgentInput(tripInput, { city: 'Rome' })).resolves.toEqual({ city: 'Rome' });
  });

  it('reports the issue paths as a ZodError', async () => {
    const error = await parseAgentInput(tripInput, { city: 'R' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(z.ZodError);
    expect((error as z.ZodError).issues.map(({ path }) => path)).toEqual([['city']]);
  });

  it('keeps a Zod raw shape working', async () => {
    await expect(parseAgentInput({ city: z.string() }, { city: 'Rome', extra: 1 })).resolves.toEqual({ city: 'Rome' });
  });
});
