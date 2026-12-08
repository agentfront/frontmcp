import { Tool, ToolContext, z } from '@frontmcp/sdk';

let checks = 0;

/** An output schema that stamps each value it checks with the count of its checks so far. */
const stampingOutput = {
  '~standard': {
    version: 1 as const,
    vendor: 'e2e',
    validate: (value: unknown) => ({ value: { ...(value as object), stamp: ++checks } }),
  },
};

@Tool({
  name: 'stamped_quote',
  description: 'Quotes a price; its output schema stamps each check of the quote',
  inputSchema: { amount: z.number().positive() },
  outputSchema: stampingOutput,
  outputJsonSchema: {
    type: 'object',
    properties: { price: { type: 'number' }, stamp: { type: 'number' } },
  },
  idempotent: true,
})
export default class StampedQuoteTool extends ToolContext {
  async execute(input: { amount: number }) {
    return { price: input.amount * 2 };
  }
}
