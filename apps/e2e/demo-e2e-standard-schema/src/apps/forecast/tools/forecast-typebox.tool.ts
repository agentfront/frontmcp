import { Type } from '@sinclair/typebox';

import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'forecast-typebox',
  description: 'Forecast for a city, declared with TypeBox',
  inputSchema: Type.Object({ city: Type.String({ minLength: 2 }), days: Type.Optional(Type.Number()) }),
  outputSchema: Type.Object({ city: Type.String(), days: Type.Number() }),
})
export default class ForecastTypeBoxTool extends ToolContext {
  async execute(input: { city: string; days?: number }) {
    return { city: input.city, days: input.days ?? 1 };
  }
}
