import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

/** A tool whose widget joins the address of a link from two fields of the output, on two lines. */
@Tool({
  name: 'joined-link',
  description: 'Show a link to a place on a site.',
  inputSchema: { base: z.string(), path: z.string() },
  outputSchema: { base: z.string(), path: z.string() },
  ui: {
    servingMode: 'inline',
    template: ({ output, helpers }) => {
      const { base, path } = output as { base: string; path: string };
      return helpers.html`<a id="joined" href="${base}\n${path}">Open</a>`;
    },
  },
})
export default class JoinedLinkTool extends ToolContext {
  async execute({ base, path }: { base: string; path: string }) {
    return { base, path };
  }
}
