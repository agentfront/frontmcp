import 'reflect-metadata';

import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { createMockOwner, createMockProviderRegistry } from '../../__test-utils__/mocks';
import { FrontMcpPrompt, PromptContext } from '../../common';
import { EntrySchemaError, InvalidInputError } from '../../errors';
import { PromptInstance } from '../prompt.instance';
import { normalizePrompt } from '../prompt.utils';

const briefJsonSchema = {
  type: 'object',
  properties: {
    city: { type: 'string', minLength: 2, description: 'City name' },
    style: { type: 'string', enum: ['short', 'long'] },
  },
  required: ['city'],
};

const briefSchemas: Record<string, unknown> = {
  zod: z.object({ city: z.string().min(2).describe('City name'), style: z.enum(['short', 'long']).optional() }),
  'zod raw shape': { city: z.string().min(2).describe('City name'), style: z.enum(['short', 'long']).optional() },
  valibot: toStandardJsonSchema(
    v.object({
      city: v.pipe(v.string(), v.minLength(2), v.description('City name')),
      style: v.optional(v.picklist(['short', 'long'])),
    }),
  ),
  arktype: type({ city: type('string>=2').describe('City name'), 'style?': "'short' | 'long'" }),
  typebox: Type.Object({
    city: Type.String({ minLength: 2, description: 'City name' }),
    style: Type.Optional(Type.Union([Type.Literal('short'), Type.Literal('long')])),
  }),
  'json-schema': briefJsonSchema,
};

async function instanceWith(metadata: Record<string, unknown>): Promise<PromptInstance> {
  @FrontMcpPrompt({ name: 'brief', ...metadata })
  class BriefPrompt extends PromptContext {
    async execute(args: Record<string, unknown>) {
      return `Brief for ${String(args['city'])}`;
    }
  }
  const instance = new PromptInstance(normalizePrompt(BriefPrompt), createMockProviderRegistry(), createMockOwner());
  await instance.ready;
  return instance;
}

describe('a prompt with argsSchema (#1841)', () => {
  it.each(Object.entries(briefSchemas))('lists the arguments of a %s schema', async (_library, argsSchema) => {
    const instance = await instanceWith({ argsSchema });

    expect(instance.metadata.arguments).toEqual([
      { name: 'city', description: 'City name', required: true },
      { name: 'style', required: false },
    ]);
  });

  it.each(Object.entries(briefSchemas))('validates arguments with a %s schema', async (_library, argsSchema) => {
    const instance = await instanceWith({ argsSchema });

    await expect(instance.parseArguments({ city: 'Paris', style: 'long' })).resolves.toEqual({
      city: 'Paris',
      style: 'long',
    });
    const refused = await instance.parseArguments({ city: 'P', style: 'medium' }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(InvalidInputError);
    const paths = ((refused as InvalidInputError).validationErrors as Array<{ path: unknown[] }>).map(
      (issue) => issue.path,
    );
    expect(paths).toEqual(expect.arrayContaining([['city'], ['style']]));
  });

  it('gives execute() the value a schema gives, such as a coerced number', async () => {
    const instance = await instanceWith({ argsSchema: z.object({ days: z.coerce.number().int() }) });

    await expect(instance.parseArguments({ days: '3' })).resolves.toEqual({ days: 3 });
  });

  it('awaits a schema that validates asynchronously', async () => {
    const instance = await instanceWith({
      argsSchema: z.object({ city: z.string().refine(async (city) => city !== 'Atlantis', 'No such city') }),
    });

    await expect(instance.parseArguments({ city: 'Paris' })).resolves.toEqual({ city: 'Paris' });
    await expect(instance.parseArguments({ city: 'Atlantis' })).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('lists argsJsonSchema for a schema that gives no JSON Schema, and still validates with the schema', async () => {
    const instance = await instanceWith({
      argsSchema: v.object({ city: v.pipe(v.string(), v.minLength(2)) }),
      argsJsonSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    });

    expect(instance.metadata.arguments).toEqual([{ name: 'city', required: true }]);
    await expect(instance.parseArguments({ city: 'P' })).rejects.toBeInstanceOf(InvalidInputError);
  });

  it('refuses at startup a schema with no JSON Schema, a schema that is not an object, and both options', async () => {
    await expect(instanceWith({ argsSchema: v.object({ city: v.string() }) })).rejects.toThrow(EntrySchemaError);
    await expect(instanceWith({ argsSchema: type('string') })).rejects.toThrow(
      'Prompt "brief": its argsSchema must describe an object',
    );
    await expect(instanceWith({ argsSchema: briefJsonSchema, arguments: [{ name: 'city' }] })).rejects.toThrow(
      'set arguments or argsSchema, not both',
    );
  });
});
