import { z } from '@frontmcp/lazy-zod';
import { runInInputScope, Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  first: z.string().describe('The first action to confirm'),
  second: z.string().describe('The second action to confirm'),
};

/**
 * Asks to confirm two actions at once, each through `confirm` in an input scope of its own: the client gets one
 * question per action (`first/tool:confirm:1/elicitation-1`, `second/tool:confirm:1/elicitation-1`), and each action gets
 * its own answer on the retry, whichever asks first.
 */
@Tool({
  name: 'confirm-both',
  description: 'Asks to confirm two actions at once, each under its own input keys',
  inputSchema,
})
export default class ConfirmBothTool extends ToolContext {
  async execute(input: z.infer<z.ZodObject<typeof inputSchema>>) {
    const settled = await Promise.allSettled(
      (['first', 'second'] as const).map((step) =>
        runInInputScope(step, () => this.callTool('confirm', { action: input[step] })),
      ),
    );
    const failed = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (failed) throw failed.reason;
    const [first, second] = settled.map((outcome) => (outcome as PromiseFulfilledResult<unknown>).value);
    return { first, second };
  }
}
