import { toStandardJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';

import { Job, JobContext } from '@frontmcp/sdk';

@Job({
  name: 'scale-forecast',
  description: 'Scales a forecast; its input and output are Valibot schemas',
  inputSchema: toStandardJsonSchema(v.object({ city: v.pipe(v.string(), v.minLength(2)), days: v.number() })),
  outputSchema: toStandardJsonSchema(v.object({ city: v.string(), hours: v.number() })),
})
export default class ScaleForecastJob extends JobContext {
  async execute(input: { city: string; days: number }) {
    return { city: input.city, hours: input.days * 24 };
  }
}
