import * as v from 'valibot';

import { Tool, ToolContext } from '@frontmcp/sdk';

const reservedCities = new Set(['Atlantis']);

@Tool({
  name: 'reserve-city',
  description: 'Reserves a city name; its Valibot schema checks the name asynchronously',
  inputSchema: v.objectAsync({
    city: v.pipeAsync(
      v.string(),
      v.checkAsync(async (city) => !reservedCities.has(city), 'This city is already reserved'),
    ),
  }),
  inputJsonSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
})
export default class ReserveCityTool extends ToolContext {
  async execute(input: { city: string }) {
    return { reserved: input.city };
  }
}
