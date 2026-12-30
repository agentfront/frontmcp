import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

/** A tool with a widget that writes the text for the model itself. */
@Tool({
  name: 'own-text-seats',
  description: 'Say how many seats are free.',
  inputSchema: {},
  outputSchema: { free: z.number() },
  ui: {
    template: ({ output, helpers }) =>
      helpers.html`<p id="free">${(output as { free: number }).free} seats are free</p>`,
  },
})
export default class OwnTextSeatsTool extends ToolContext {
  async execute() {
    return { content: [{ type: 'text' as const, text: 'Two seats are free.' }], structuredContent: { free: 2 } };
  }
}
