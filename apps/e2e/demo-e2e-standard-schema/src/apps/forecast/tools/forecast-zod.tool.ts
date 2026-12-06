import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'forecast-zod',
  description: 'Forecast for a city, declared with a Zod raw shape',
  inputSchema: { city: z.string().min(2), days: z.number().optional() },
  outputSchema: z.object({ city: z.string(), days: z.number() }),
})
export default class ForecastZodTool extends ToolContext {
  async execute(input: { city: string; days?: number | undefined }) {
    return { city: input.city, days: input.days ?? 1 };
  }
}
