import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = { msg: z.string().default('ping') };

/**
 * Tool that is hidden from discovery but available on this platform.
 * Tests interaction between visibility: 'hidden' and availableWhen.
 * Should NOT appear in tools/list, but should be callable.
 */
@Tool({
  name: 'hidden_but_available',
  description: 'Hidden tool on current platform',
  inputSchema,
  visibility: 'hidden',
  availableWhen: { os: [process.platform] },
})
export default class HiddenButAvailableTool extends ToolContext {
  async execute(input: { msg: string }) {
    return `hidden but available: ${input.msg}`;
  }
}
