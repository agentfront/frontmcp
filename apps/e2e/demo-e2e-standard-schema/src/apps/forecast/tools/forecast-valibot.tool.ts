import { toStandardJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';

import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'forecast-valibot',
  description: 'Forecast for a city, declared with Valibot',
  inputSchema: toStandardJsonSchema(
    v.object({ city: v.pipe(v.string(), v.minLength(2)), days: v.optional(v.number()) }),
  ),
  outputSchema: toStandardJsonSchema(v.object({ city: v.string(), days: v.number() })),
})
export default class ForecastValibotTool extends ToolContext {
  async execute(input: { city: string; days?: number | undefined }) {
    return { city: input.city, days: input.days ?? 1 };
  }
}
