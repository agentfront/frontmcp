import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

import { cancelProbe } from '../cancel-probe';

const inputSchema = {
  maxMs: z.number().int().min(100).max(30_000).default(10_000),
};

/** Asks the client for input only once its task was cancelled: the pause comes after the cancel, and must lose. */
@Tool({
  name: 'ask-after-cancel',
  description: 'Waits for tasks/cancel, then asks the client a question',
  inputSchema,
  execution: { taskSupport: 'optional' },
})
export default class AskAfterCancelTool extends ToolContext {
  async execute(input: z.output<z.ZodObject<typeof inputSchema>>): Promise<{ answered: boolean }> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, input.maxMs);
      this.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    cancelProbe.runs += 1;
    const answer = await this.elicit('Still want the report?', z.object({ wanted: z.boolean() }));
    return { answered: answer.status === 'accept' };
  }
}
