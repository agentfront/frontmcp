import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const tree: z.ZodType = z.lazy(() =>
  z.union(['root', 'branch', 'leaf'].map((kind) => z.object({ kind: z.literal(kind), next: tree.optional() }))),
);

@Tool({
  name: 'import-tree',
  description: 'Reads a tree from JSON text with a schema of its own',
  inputSchema: { json: z.string() },
})
export default class ImportTreeTool extends ToolContext {
  async execute({ json }: { json: string }) {
    tree.parse(JSON.parse(json));
    return { imported: true };
  }
}
