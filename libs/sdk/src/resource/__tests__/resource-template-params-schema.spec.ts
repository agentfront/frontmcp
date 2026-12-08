import 'reflect-metadata';

import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { createMockOwner, createMockProviderRegistry } from '../../__test-utils__/mocks';
import { FrontMcpResourceTemplate } from '../../common/decorators/resource.decorator';
import { EntrySchemaError, InvalidInputError } from '../../errors';
import { ResourceInstance } from '../resource.instance';
import { normalizeResourceTemplate } from '../resource.utils';

const dayJsonSchema = {
  type: 'object',
  properties: { city: { type: 'string', minLength: 2 }, day: { type: 'string', enum: ['today', 'tomorrow'] } },
  required: ['city', 'day'],
};

const daySchemas: Record<string, unknown> = {
  zod: z.object({ city: z.string().min(2), day: z.enum(['today', 'tomorrow']) }),
  'zod raw shape': { city: z.string().min(2), day: z.enum(['today', 'tomorrow']) },
  valibot: toStandardJsonSchema(
    v.object({ city: v.pipe(v.string(), v.minLength(2)), day: v.picklist(['today', 'tomorrow']) }),
  ),
  arktype: type({ city: 'string>=2', day: "'today' | 'tomorrow'" }),
  typebox: Type.Object({
    city: Type.String({ minLength: 2 }),
    day: Type.Union([Type.Literal('today'), Type.Literal('tomorrow')]),
  }),
  'json-schema': dayJsonSchema,
};

async function templateWith(paramsSchema: unknown, uriTemplate = 'forecast://{city}/{day}'): Promise<ResourceInstance> {
  @FrontMcpResourceTemplate({ name: 'forecast-day', uriTemplate, paramsSchema: paramsSchema as never })
  class ForecastDay {
    execute(uri: string) {
      return { text: uri };
    }
  }
  const instance = new ResourceInstance(
    normalizeResourceTemplate(ForecastDay),
    createMockProviderRegistry(),
    createMockOwner(),
  );
  await instance.ready;
  return instance;
}

describe('a resource template with paramsSchema (#1841)', () => {
  it.each(Object.entries(daySchemas))('validates the parameters with a %s schema', async (_library, schema) => {
    const instance = await templateWith(schema);
    const { params } = instance.matchUri('forecast://Paris/today');

    await expect(instance.parseParams(params)).resolves.toEqual({ city: 'Paris', day: 'today' });
    const refused = await instance
      .parseParams(instance.matchUri('forecast://P/someday').params)
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(InvalidInputError);
    expect((refused as InvalidInputError).message).toContain('Invalid resource template parameters');
    const paths = ((refused as InvalidInputError).validationErrors as Array<{ path: unknown[] }>).map(
      (issue) => issue.path,
    );
    expect(paths).toEqual(expect.arrayContaining([['city'], ['day']]));
  });

  it('gives execute() the value a schema gives, such as a coerced number', async () => {
    const instance = await templateWith(z.object({ id: z.coerce.number().int() }), 'orders://{id}');

    await expect(instance.parseParams({ id: '42' })).resolves.toEqual({ id: 42 });
  });

  it('passes the parameters through as they are without paramsSchema', async () => {
    const instance = await templateWith(undefined);

    await expect(instance.parseParams({ city: 'Paris', day: 'today' })).resolves.toEqual({
      city: 'Paris',
      day: 'today',
    });
  });

  it('refuses at startup a schema that names a variable the template lacks, or is not an object', async () => {
    await expect(templateWith({ town: z.string() }, 'forecast://{city}')).rejects.toThrow(
      'Resource template "forecast-day": its paramsSchema names town, which forecast://{city} has no variable for.',
    );
    await expect(templateWith(type('string'), 'forecast://{city}')).rejects.toThrow(EntrySchemaError);
  });

  it('takes a Standard Schema that gives no JSON Schema, checked when a read runs', async () => {
    const instance = await templateWith(v.object({ city: v.pipe(v.string(), v.minLength(2)) }), 'forecast://{city}');

    await expect(instance.parseParams({ city: 'P' })).rejects.toBeInstanceOf(InvalidInputError);
  });
});
