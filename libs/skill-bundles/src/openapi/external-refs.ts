import type { McpOpenAPITool } from 'mcp-from-openapi';

import { externalRefs } from '@frontmcp/adapter-openapi/document-loader';
import { outputSchemaOf } from '@frontmcp/adapter-openapi/output-schema';

type Paths = Record<string, Record<string, { responses?: Record<string, unknown> } | undefined> | undefined>;

/** Refuse an operation whose input or answer is in another document that was not read: a bundle would not describe it. */
export function assertNoExternalRefs(tools: McpOpenAPITool[], document: object | undefined): void {
  const { paths } = (document ?? {}) as { paths?: Paths };
  for (const tool of tools) {
    const { path, method, operationId } = tool.metadata;
    const answers = Object.entries(paths?.[path]?.[method.toLowerCase()]?.responses ?? {}).flatMap(
      ([status, response]) => {
        const isAnswer = status.startsWith('2') || status === 'default';
        return isAnswer ? [{ $ref: (response as { $ref?: unknown } | null)?.$ref }] : [];
      },
    );
    const refs = externalRefs([tool.inputSchema, outputSchemaOf(tool), answers], { areSchemas: true });
    if (refs.length === 0) continue;
    throw new Error(
      `compileSkilledBundleFromOpenApi: operationId "${operationId ?? tool.name}" needs ${refs.slice(0, 3).join(', ')}, ` +
        'and a $ref to another document is not read by default. Pass options.refResolution to read it, such as ' +
        "{ allowedProtocols: ['https'], allowedHosts: ['schemas.example.com'] }, or put the schema in the document.",
    );
  }
}
