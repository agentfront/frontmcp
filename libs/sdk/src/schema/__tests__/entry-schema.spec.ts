import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { EntrySchemaError } from '../../errors';
import {
  bridgedSchemaSource,
  declaredShapeOf,
  isStandardSchema,
  isTypeBoxSchema,
  isZodRawShape,
  isZodSchema,
  resolveEntrySchema,
} from '../entry-schema';
import { compileJsonSchemaCheck } from '../json-schema-check';

const weatherJsonSchema = {
  type: 'object',
  properties: { city: { type: 'string', minLength: 2 }, days: { type: 'number' } },
  required: ['city'],
};

const weatherSchemas = {
  zod: z.object({ city: z.string().min(2), days: z.number().optional() }),
  valibot: toStandardJsonSchema(v.object({ city: v.pipe(v.string(), v.minLength(2)), days: v.optional(v.number()) })),
  arktype: type({ city: 'string>=2', 'days?': 'number' }),
  typebox: Type.Object({ city: Type.String({ minLength: 2 }), days: Type.Optional(Type.Number()) }),
  'json-schema': weatherJsonSchema,
};

/** A schema as TypeBox 1.x builds it (ESM only, so made by hand here): JSON Schema with a non-enumerable `~kind`. */
function typeBoxOneSchema(): Record<string, unknown> {
  return Object.defineProperty({ ...weatherJsonSchema }, '~kind', { value: 'Object', enumerable: false });
}

function withoutDialect(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = schema ?? {};
  return rest;
}

describe('resolveEntrySchema', () => {
  it.each(Object.entries(weatherSchemas))('names %s as the vendor', (vendor, schema) => {
    expect(resolveEntrySchema(schema).vendor).toBe(vendor);
  });

  it('gives the same JSON Schema for an equivalent schema in every library', () => {
    const golden = withoutDialect(resolveEntrySchema(weatherSchemas.zod).jsonSchema('input'));
    for (const schema of Object.values(weatherSchemas)) {
      expect(withoutDialect(resolveEntrySchema(schema).jsonSchema('input'))).toEqual(golden);
    }
  });

  it('resolves a raw shape as z.object() with its keys', () => {
    const shape = { city: z.string() };
    const resolved = resolveEntrySchema(shape);
    expect(resolved.vendor).toBe('zod');
    expect(resolved.shape).toBe(shape);
    expect(resolved.zod.parse({ city: 'Paris', extra: 1 })).toEqual({ city: 'Paris' });
    expect(declaredShapeOf(z.object(shape))).toEqual(shape);
    expect(declaredShapeOf(weatherSchemas.arktype)).toEqual({});
    expect(declaredShapeOf(undefined)).toEqual({});
  });

  it('resolves each schema object once', () => {
    expect(resolveEntrySchema(weatherSchemas.valibot)).toBe(resolveEntrySchema(weatherSchemas.valibot));
  });

  it('keeps the value a Standard Schema gives and maps its issues to custom Zod issues with plain paths', () => {
    const resolved = resolveEntrySchema(weatherSchemas.valibot);
    expect(resolved.zod.parse({ city: 'Paris', extra: 1 })).toEqual({ city: 'Paris' });
    const failure = resolved.zod.safeParse({ city: 'P', days: 'x' });
    expect(failure.error?.issues.map(({ code, path }) => ({ code, path }))).toEqual([
      { code: 'custom', path: ['city'] },
      { code: 'custom', path: ['days'] },
    ]);
  });

  it('nests the issues of a bridged schema under the key that holds it', () => {
    const outer = z.object({ weather: resolveEntrySchema(weatherSchemas.arktype).zod });
    const failure = outer.safeParse({ weather: { city: 1 } });
    expect(failure.error?.issues[0].path).toEqual(['weather', 'city']);
  });

  it('marks the Zod schema built around a Standard Schema with its source', () => {
    const resolved = resolveEntrySchema(weatherSchemas.arktype);
    expect(bridgedSchemaSource(resolved.zod)).toBe(resolved);
    expect(bridgedSchemaSource(weatherSchemas.zod)).toBeUndefined();
  });

  it('has no JSON Schema for a Standard Schema without Standard JSON Schema', () => {
    expect(resolveEntrySchema(v.object({ city: v.string() })).jsonSchema('input')).toBeUndefined();
  });

  it('checks a TypeBox schema as JSON Schema and lists it without its markers (#1841)', () => {
    for (const schema of [weatherSchemas.typebox, typeBoxOneSchema()]) {
      const resolved = resolveEntrySchema(schema);
      const listed = resolved.jsonSchema('input') ?? {};
      expect(resolved.vendor).toBe('typebox');
      expect(Object.getOwnPropertySymbols(listed)).toEqual([]);
      expect(JSON.stringify(listed)).not.toContain('~kind');
      expect(resolved.zod.parse({ city: 'Paris', days: 2 })).toEqual({ city: 'Paris', days: 2 });
      expect(resolved.zod.safeParse({ city: 'P' }).error?.issues[0].path).toEqual(['city']);
    }
  });

  it('refuses a value that is not a schema', () => {
    expect(() => resolveEntrySchema('string')).toThrow(EntrySchemaError);
    expect(() => resolveEntrySchema(null)).toThrow(EntrySchemaError);
  });
});

describe('schema detection', () => {
  it('tells Zod, raw shapes, Standard Schemas and JSON Schema objects apart', () => {
    expect(isZodSchema(weatherSchemas.zod)).toBe(true);
    expect(isZodSchema(weatherSchemas.arktype)).toBe(false);
    expect(isStandardSchema(weatherSchemas.arktype)).toBe(true);
    expect(isStandardSchema(weatherJsonSchema)).toBe(false);
    expect(isTypeBoxSchema(weatherSchemas.typebox)).toBe(true);
    expect(isTypeBoxSchema(typeBoxOneSchema())).toBe(true);
    expect(isTypeBoxSchema({ ...weatherJsonSchema, '~kind': 'Object' })).toBe(false);
    expect(isTypeBoxSchema(weatherJsonSchema)).toBe(false);
    expect(isZodRawShape({ city: z.string() })).toBe(true);
    expect(isZodRawShape({})).toBe(true);
    expect(isZodRawShape(weatherJsonSchema)).toBe(false);
  });
});

describe('compileJsonSchemaCheck', () => {
  it('accepts a valid value and reports each problem with its path', () => {
    const check = compileJsonSchemaCheck(weatherJsonSchema);
    expect(check({ city: 'Paris' })).toBeUndefined();
    const issues = check({ days: 'x' });
    expect(issues?.map((issue) => issue.path)).toEqual(expect.arrayContaining([['city'], ['days']]));
  });

  it('checks a draft-07 schema through the SDK validator', () => {
    const check = compileJsonSchemaCheck({ $schema: 'http://json-schema.org/draft-07/schema#', ...weatherJsonSchema });
    expect(check({ city: 'Paris' })).toBeUndefined();
    expect(check({ city: 1 })?.length).toBeGreaterThan(0);
  });

  it.each([
    ['no dialect', {}],
    ['2020-12', { $schema: 'https://json-schema.org/draft/2020-12/schema' }],
    ['2019-09', { $schema: 'https://json-schema.org/draft/2019-09/schema' }],
    ['draft-07', { $schema: 'http://json-schema.org/draft-07/schema#' }],
  ])('checks a value with its own schema when another one has the same $id (%s)', (label, dialect) => {
    const amount = (limits: object) => ({
      ...dialect,
      $id: `https://schemas.example.com/${label.replaceAll(' ', '-')}/amount.json`,
      type: 'object',
      properties: { amount: { type: 'integer', ...limits } },
    });
    const upToTen = compileJsonSchemaCheck(amount({ maximum: 10 }));
    const any = compileJsonSchemaCheck(amount({}));

    expect(upToTen({ amount: 10 })).toBeUndefined();
    expect(any({ amount: 11 })).toBeUndefined();
  });

  it('reads array indexes in a path as numbers', () => {
    const check = compileJsonSchemaCheck({ type: 'array', items: { type: 'string' } });
    expect(check(['a', 2])?.[0].path).toEqual([1]);
  });
});
