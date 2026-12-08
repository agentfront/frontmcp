import 'reflect-metadata';

import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { z } from '@frontmcp/lazy-zod';

import { Agent, AgentContext, Job, JobContext, Tool, ToolContext } from '../../';
import { jsonSchema } from '../../../schema/json-schema';

// Type-level tests, verified by `nx typecheck sdk`: each ts-expect-error must match a real type error.

const forecastJsonSchema = {
  type: 'object',
  properties: { city: { type: 'string' } },
  required: ['city'],
} as const;

@Tool({ name: 'zod-object', inputSchema: z.object({ city: z.string() }), outputSchema: z.object({ temp: z.number() }) })
class ZodObjectTool extends ToolContext {
  async execute(input: { city: string }) {
    return { temp: input.city.length };
  }
}

@Tool({
  name: 'valibot',
  inputSchema: toStandardJsonSchema(v.object({ city: v.string(), days: v.optional(v.number()) })),
  outputSchema: toStandardJsonSchema(v.object({ temp: v.number() })),
})
class ValibotTool extends ToolContext {
  async execute(input: { city: string; days?: number | undefined }) {
    return { temp: input.days ?? 0 };
  }
}

@Tool({
  name: 'arktype',
  inputSchema: type({ city: 'string', 'days?': 'number' }),
  outputSchema: type({ temp: 'number' }),
})
class ArkTypeTool extends ToolContext {
  async execute(input: { city: string; days?: number }) {
    return { temp: input.days ?? 0 };
  }
}

@Tool({
  name: 'typebox',
  inputSchema: Type.Object({ city: Type.String(), days: Type.Optional(Type.Number()) }),
  outputSchema: Type.Object({ temp: Type.Number() }),
})
class TypeBoxTool extends ToolContext {
  async execute(input: { city: string; days?: number }) {
    return { temp: input.days ?? 0 };
  }
}

/** The shape of a TypeBox 1.x schema, which carries no value type: name it with jsonSchema<Static<typeof Schema>>(). */
interface TypeBoxOneObject {
  readonly '~kind': 'Object';
  readonly type: 'object';
  readonly properties: { readonly city: { readonly '~kind': 'String'; readonly type: 'string' } };
}
const typeBoxOneForecast = Object.defineProperty(
  { type: 'object', properties: { city: { type: 'string' } } },
  '~kind',
  { value: 'Object', enumerable: false },
) as unknown as TypeBoxOneObject;

@Tool({ name: 'typebox-one', inputSchema: jsonSchema<{ city: string }>(typeBoxOneForecast) })
class TypeBoxOneTool extends ToolContext {
  async execute(input: { city: string }) {
    return { city: input.city };
  }
}

@Tool({ name: 'json-schema', inputSchema: forecastJsonSchema })
class JsonSchemaTool extends ToolContext {
  async execute(input: Record<string, unknown>) {
    return { city: input['city'] };
  }
}

@Tool({ name: 'typed-json-schema', inputSchema: jsonSchema<{ city: string }>(forecastJsonSchema) })
class TypedJsonSchemaTool extends ToolContext {
  async execute(input: { city: string }) {
    return { city: input.city };
  }
}

function _testTypeBoxWrongParam() {
  // @ts-expect-error - execute() param { city: number } does not match the TypeBox input { city: string }
  @Tool({ name: 'typebox-wrong', inputSchema: Type.Object({ city: Type.String() }) })
  class TypeBoxWrongParam extends ToolContext {
    async execute(input: { city: number }) {
      return input;
    }
  }
  void TypeBoxWrongParam;
}

function _testValibotWrongParam() {
  // @ts-expect-error - execute() param { city: number } does not match the Valibot input { city: string }
  @Tool({ name: 'valibot-wrong', inputSchema: toStandardJsonSchema(v.object({ city: v.string() })) })
  class ValibotWrongParam extends ToolContext {
    async execute(input: { city: number }) {
      return input;
    }
  }
  void ValibotWrongParam;
}

function _testArkTypeWrongReturn() {
  // @ts-expect-error - execute() returns { temp: string } but the ArkType outputSchema expects { temp: number }
  @Tool({ name: 'arktype-wrong', inputSchema: type({ city: 'string' }), outputSchema: type({ temp: 'number' }) })
  class ArkTypeWrongReturn extends ToolContext {
    async execute(input: { city: string }) {
      return { temp: input.city };
    }
  }
  void ArkTypeWrongReturn;
}

function _testTypedJsonSchemaWrongParam() {
  // @ts-expect-error - execute() param { city: number } does not match jsonSchema<{ city: string }>
  @Tool({ name: 'typed-json-wrong', inputSchema: jsonSchema<{ city: string }>(forecastJsonSchema) })
  class TypedJsonSchemaWrongParam extends ToolContext {
    async execute(input: { city: number }) {
      return input;
    }
  }
  void TypedJsonSchemaWrongParam;
}

@Job({
  name: 'valibot-job',
  inputSchema: toStandardJsonSchema(v.object({ city: v.string() })),
  outputSchema: type({ hours: 'number' }),
})
class ValibotJob extends JobContext {
  async execute(input: { city: string }) {
    return { hours: input.city.length };
  }
}

@Agent({
  name: 'arktype-agent',
  inputSchema: type({ topic: 'string' }),
  llm: { provider: 'openai', model: 'gpt-4', apiKey: 'test-key' },
})
class ArkTypeAgent extends AgentContext {
  override async execute(input: { topic: string }) {
    return { result: input.topic };
  }
}

function _testJobWrongParam() {
  // @ts-expect-error - execute() param { city: number } does not match the Valibot input { city: string }
  @Job({ name: 'job-wrong', inputSchema: toStandardJsonSchema(v.object({ city: v.string() })), outputSchema: {} })
  class JobWrongParam extends JobContext {
    async execute(input: { city: number }) {
      return input;
    }
  }
  void JobWrongParam;
}

function _testAgentWrongParam() {
  // @ts-expect-error - execute() param { topic: number } does not match the ArkType input { topic: string }
  @Agent({
    name: 'agent-wrong',
    inputSchema: type({ topic: 'string' }),
    llm: { provider: 'openai', model: 'gpt-4', apiKey: 'test-key' },
  })
  class AgentWrongParam extends AgentContext {
    override async execute(input: { topic: number }) {
      return { result: input.topic };
    }
  }
  void AgentWrongParam;
}

void ZodObjectTool;
void ValibotJob;
void ArkTypeAgent;
void _testJobWrongParam;
void _testAgentWrongParam;
void ValibotTool;
void ArkTypeTool;
void TypeBoxTool;
void TypeBoxOneTool;
void _testTypeBoxWrongParam;
void JsonSchemaTool;
void TypedJsonSchemaTool;
void _testValibotWrongParam;
void _testArkTypeWrongReturn;
void _testTypedJsonSchemaWrongParam;

describe('Tool, job and agent decorator type safety with Standard Schema and JSON Schema', () => {
  it('type assertions are verified by tsc (nx typecheck sdk)', () => {
    expect(ZodObjectTool).toBeDefined();
  });
});
