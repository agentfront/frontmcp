import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  op: z.enum(['set', 'get']),
  key: z.string(),
};

type Input = z.infer<z.ZodObject<typeof inputSchema>>;

@Tool({ name: 'note', description: "Keeps a note in the caller's secure store", inputSchema })
export default class NoteTool extends ToolContext {
  async execute(input: Input) {
    if (input.op === 'set') {
      await this.secureStore.set(input.key, 'kept');
      return { present: true };
    }
    return { present: (await this.secureStore.get<string>(input.key)) !== undefined };
  }
}
