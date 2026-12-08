import { jsonSchema, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'either-shape',
  description: 'Returns a CallToolResult; its JSON Schema output is a union of two objects with no top-level type',
  inputSchema: jsonSchema<{ shape: Record<string, unknown> }>({
    type: 'object',
    properties: { shape: { type: 'object' } },
    required: ['shape'],
  }),
  outputSchema: {
    anyOf: [
      { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
      { type: 'object', properties: { y: { type: 'number' } }, required: ['y'] },
    ],
  },
})
export default class EitherShapeTool extends ToolContext {
  async execute(input: { shape: Record<string, unknown> }) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(input.shape) }], structuredContent: input.shape };
  }
}
