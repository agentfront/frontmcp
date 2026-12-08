import 'reflect-metadata';

import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { prompt, Prompt, PromptContext } from '../../';
import { jsonSchema } from '../../../schema/json-schema';

// Type-level tests for argsSchema (#1841), verified by `nx typecheck sdk`: each ts-expect-error must match a real type error.

@Prompt({ name: 'zod', argsSchema: { city: z.string(), days: z.coerce.number().optional() } })
class ZodPrompt extends PromptContext {
  async execute(args: { city: string; days?: number }) {
    return `${args.city} ${args.days ?? 1}`;
  }
}

@Prompt({ name: 'valibot', argsSchema: toStandardJsonSchema(v.object({ city: v.string() })) })
class ValibotPrompt extends PromptContext {
  async execute(args: { city: string }) {
    return args.city;
  }
}

@Prompt({ name: 'arktype', argsSchema: type({ city: 'string', 'style?': "'short' | 'long'" }) })
class ArkTypePrompt extends PromptContext {
  async execute(args: { city: string; style?: 'short' | 'long' }) {
    return args.city;
  }
}

@Prompt({ name: 'typebox', argsSchema: Type.Object({ city: Type.String() }) })
class TypeBoxPrompt extends PromptContext {
  async execute(args: { city: string }) {
    return args.city;
  }
}

@Prompt({
  name: 'json-schema',
  argsSchema: jsonSchema<{ city: string }>({ type: 'object', properties: { city: { type: 'string' } } }),
})
class JsonSchemaPrompt extends PromptContext {
  async execute(args: { city: string }) {
    return args.city;
  }
}

@Prompt({ name: 'listed', arguments: [{ name: 'city', required: true }] })
class ListedPrompt extends PromptContext {
  async execute(args: Record<string, string>) {
    return args['city'] ?? '';
  }
}

const functional = prompt({ name: 'functional', argsSchema: type({ city: 'string' }) })((args) => {
  const city: string = args.city;
  return { messages: [{ role: 'user', content: { type: 'text', text: city } }] };
});

function _testArkTypeWrongParam() {
  // @ts-expect-error - execute() param { city: number } does not match the ArkType args { city: string }
  @Prompt({ name: 'arktype-wrong', argsSchema: type({ city: 'string' }) })
  class ArkTypeWrongParam extends PromptContext {
    async execute(args: { city: number }) {
      return String(args.city);
    }
  }
  void ArkTypeWrongParam;
}

function _testTypeBoxWrongParam() {
  // @ts-expect-error - execute() param { town: string } does not match the TypeBox args { city: string }
  @Prompt({ name: 'typebox-wrong', argsSchema: Type.Object({ city: Type.String() }) })
  class TypeBoxWrongParam extends PromptContext {
    async execute(args: { town: string }) {
      return args.town;
    }
  }
  void TypeBoxWrongParam;
}

function _testFunctionalWrongUse() {
  prompt({ name: 'functional-wrong', argsSchema: { days: z.coerce.number() } })((args) => {
    // @ts-expect-error - args.days is a number, not a string
    const days: string = args.days;
    return { messages: [{ role: 'user', content: { type: 'text', text: days } }] };
  });
}

void ZodPrompt;
void ValibotPrompt;
void ArkTypePrompt;
void TypeBoxPrompt;
void JsonSchemaPrompt;
void ListedPrompt;
void functional;
void _testArkTypeWrongParam;
void _testTypeBoxWrongParam;
void _testFunctionalWrongUse;

describe('prompt argsSchema types', () => {
  it('is checked by the TypeScript compiler', () => {
    expect(true).toBe(true);
  });
});
