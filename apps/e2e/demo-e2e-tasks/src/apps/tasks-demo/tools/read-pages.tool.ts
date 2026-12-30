import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  pages: z.number().int().min(1).max(100).default(3),
  pageMs: z.number().int().min(0).max(10_000).default(50),
};

const outputSchema = z.object({ read: z.number() });

type Input = z.infer<z.ZodObject<typeof inputSchema>>;
type Output = z.infer<typeof outputSchema>;

/** Reports each page it reads, which the caller of a task sees as the task's status message. */
@Tool({
  name: 'read-pages',
  description: 'Reads pages one after the other and reports its progress',
  inputSchema,
  outputSchema,
  execution: { taskSupport: 'optional' },
})
export default class ReadPagesTool extends ToolContext {
  async execute({ pages, pageMs }: Input): Promise<Output> {
    for (let page = 1; page <= pages; page++) {
      await this.progress(page, pages, `reading page ${page}`);
      await new Promise((resolve) => setTimeout(resolve, pageMs));
    }
    return { read: pages };
  }
}
