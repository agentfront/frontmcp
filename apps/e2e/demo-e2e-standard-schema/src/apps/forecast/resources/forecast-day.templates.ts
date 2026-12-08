import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { jsonSchema, ResourceContext, ResourceTemplate, z } from '@frontmcp/sdk';

type DayParams = { city: string; day: 'today' | 'tomorrow' };

function dayReading(uri: string, params: DayParams) {
  return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(params) }] };
}

@ResourceTemplate({
  name: 'forecast-day-zod',
  uriTemplate: 'forecast://zod/{city}/{day}',
  paramsSchema: { city: z.string().min(2), day: z.enum(['today', 'tomorrow']) },
})
export class ForecastDayZod extends ResourceContext {
  async execute(uri: string, params: DayParams) {
    return dayReading(uri, params);
  }
}

@ResourceTemplate({
  name: 'forecast-day-valibot',
  uriTemplate: 'forecast://valibot/{city}/{day}',
  paramsSchema: toStandardJsonSchema(
    v.object({ city: v.pipe(v.string(), v.minLength(2)), day: v.picklist(['today', 'tomorrow']) }),
  ),
})
export class ForecastDayValibot extends ResourceContext {
  async execute(uri: string, params: DayParams) {
    return dayReading(uri, params);
  }
}

@ResourceTemplate({
  name: 'forecast-day-arktype',
  uriTemplate: 'forecast://arktype/{city}/{day}',
  paramsSchema: type({ city: 'string>=2', day: "'today' | 'tomorrow'" }),
})
export class ForecastDayArkType extends ResourceContext {
  async execute(uri: string, params: DayParams) {
    return dayReading(uri, params);
  }
}

@ResourceTemplate({
  name: 'forecast-day-typebox',
  uriTemplate: 'forecast://typebox/{city}/{day}',
  paramsSchema: Type.Object({
    city: Type.String({ minLength: 2 }),
    day: Type.Union([Type.Literal('today'), Type.Literal('tomorrow')]),
  }),
})
export class ForecastDayTypeBox extends ResourceContext {
  async execute(uri: string, params: DayParams) {
    return dayReading(uri, params);
  }
}

@ResourceTemplate({
  name: 'forecast-day-json-schema',
  uriTemplate: 'forecast://json-schema/{city}/{day}',
  paramsSchema: jsonSchema<DayParams>({
    type: 'object',
    properties: { city: { type: 'string', minLength: 2 }, day: { type: 'string', enum: ['today', 'tomorrow'] } },
    required: ['city', 'day'],
  }),
})
export class ForecastDayJsonSchema extends ResourceContext {
  async execute(uri: string, params: DayParams) {
    return dayReading(uri, params);
  }
}

@ResourceTemplate({
  name: 'forecast-week',
  uriTemplate: 'forecast://week/{city}/{week}',
  paramsSchema: { city: z.string(), week: z.coerce.number().int().min(1).max(53) },
})
export class ForecastWeek extends ResourceContext<{ city: string; week: number }> {
  async execute(uri: string, params: { city: string; week: number }) {
    return {
      contents: [{ uri, mimeType: 'application/json', text: JSON.stringify({ ...params, next: params.week + 1 }) }],
    };
  }
}
