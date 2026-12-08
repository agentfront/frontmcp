import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { executionTracker } from '../data/execution-tracker';

const inputSchema = {
  code: z.string().describe('A code that reads as JSON, such as 00042 or true'),
};

type Input = z.infer<z.ZodObject<typeof inputSchema>>;

@Tool({
  name: 'code-lookup',
  description: 'Answers a string that looks like JSON, cached: the cached answer must stay that string',
  inputSchema,
  outputSchema: 'string',
  cache: { ttl: 30 },
})
export default class CodeLookupTool extends ToolContext {
  async execute(input: Input): Promise<string> {
    executionTracker.increment('code-lookup');
    return input.code === 'flag' ? 'true' : '123';
  }
}
