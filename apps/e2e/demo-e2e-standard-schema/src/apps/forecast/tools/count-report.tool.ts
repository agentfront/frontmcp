import * as v from 'valibot';

import { jsonSchema, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'count-report',
  description: 'Returns a CallToolResult; its Valibot output schema gives no JSON Schema, so outputJsonSchema does',
  inputSchema: jsonSchema<{ count: number | string }>({
    type: 'object',
    properties: { count: { type: ['number', 'string'] } },
    required: ['count'],
  }),
  outputSchema: v.object({ count: v.number() }),
  outputJsonSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] },
})
export default class CountReportTool extends ToolContext {
  async execute(input: { count: number | string }) {
    const structuredContent = { count: input.count };
    return { content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }], structuredContent };
  }
}
