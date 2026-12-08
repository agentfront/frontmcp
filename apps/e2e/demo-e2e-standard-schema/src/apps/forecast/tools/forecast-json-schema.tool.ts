import { jsonSchema, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'forecast-json-schema',
  description: 'Forecast for a city, declared with a plain JSON Schema',
  inputSchema: jsonSchema<{ city: string; days?: number }>({
    type: 'object',
    properties: { city: { type: 'string', minLength: 2 }, days: { type: 'number' } },
    required: ['city'],
  }),
  outputSchema: {
    type: 'object',
    properties: { city: { type: 'string' }, days: { type: 'number' } },
    required: ['city', 'days'],
  },
})
export default class ForecastJsonSchemaTool extends ToolContext {
  async execute(input: { city: string; days?: number }) {
    return { city: input.city, days: input.days ?? 1 };
  }
}
