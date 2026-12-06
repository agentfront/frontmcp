import { type } from 'arktype';

import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'forecast-arktype',
  description: 'Forecast for a city, declared with ArkType',
  inputSchema: type({ city: 'string>=2', 'days?': 'number' }),
  outputSchema: type({ city: 'string', days: 'number' }),
})
export default class ForecastArkTypeTool extends ToolContext {
  async execute(input: { city: string; days?: number }) {
    return { city: input.city, days: input.days ?? 1 };
  }
}
