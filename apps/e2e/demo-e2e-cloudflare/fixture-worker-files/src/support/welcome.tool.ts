import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Tool, ToolContext, z } from '@frontmcp/sdk';

const folder = dirname(fileURLToPath(import.meta.url));

@Tool({
  name: 'welcome',
  description: 'Greets with a page that is rendered on the server and hydrated',
  inputSchema: { total: z.number() },
  outputSchema: { total: z.number() },
  ui: {
    template: { file: join(folder, 'welcome.widget.tsx'), exportName: 'Welcome' },
    resourceMode: 'cdn',
    hydrate: true,
    csp: { connectDomains: ['https://api.example.com'] },
  },
})
export class WelcomeTool extends ToolContext {
  async execute(input: { total: number }) {
    return { total: input.total };
  }
}
