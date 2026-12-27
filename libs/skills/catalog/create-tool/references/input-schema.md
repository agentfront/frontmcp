---
name: input-schema
description: Define the tool's input contract — raw Zod shapes, other Standard Schema libraries, JSON Schema, refinements, defaults, optional fields.
---

# `inputSchema` reference

The `inputSchema` field on `@Tool({...})` takes a **Zod raw shape** — a plain object mapping field names to Zod types. The framework wraps it in `z.object(...)` internally and validates every call. It also takes any Standard Schema or a JSON Schema object (see [Other schema libraries](#other-schema-libraries)).

## The raw-shape rule

```typescript
// ✅ Raw shape
@Tool({
  name: 'search',
  inputSchema: {
    query: z.string().min(1),
    limit: z.number().int().min(1).max(100).default(10),
  },
})

// ❌ z.object() at the top level
@Tool({
  name: 'search',
  inputSchema: z.object({
    query: z.string(),
  }),
})
```

See [`rules/input-schema-is-raw-shape.md`](../rules/input-schema-is-raw-shape.md). The wrapper is the framework's job — wrapping it yourself confuses the type inference and breaks `ToolInputOf<>`.

## Other schema libraries

`inputSchema` and `outputSchema` also take any [Standard Schema](https://standardschema.dev) (Valibot, ArkType, Effect Schema, ...), a TypeBox schema or a plain JSON Schema object. Zod stays the default and needs no extra package.

```typescript
import { Type } from '@sinclair/typebox';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import { type } from 'arktype';
import * as v from 'valibot';

import { jsonSchema, Tool, ToolContext } from '@frontmcp/sdk';

// Valibot: wrap the schema so it gives a JSON Schema for tools/list
@Tool({
  name: 'forecast_valibot',
  inputSchema: toStandardJsonSchema(v.object({ city: v.pipe(v.string(), v.minLength(2)), days: v.optional(v.number()) })),
  outputSchema: toStandardJsonSchema(v.object({ city: v.string(), days: v.number() })),
})
class ForecastValibotTool extends ToolContext {
  async execute(input: { city: string; days?: number | undefined }) {
    return { city: input.city, days: input.days ?? 1 };
  }
}

// ArkType: its schemas give a JSON Schema themselves
@Tool({ name: 'forecast_arktype', inputSchema: type({ city: 'string>=2', 'days?': 'number' }) })

// TypeBox 0.34 (@sinclair/typebox): its schemas are JSON Schema, and execute() is typed from Static
@Tool({
  name: 'forecast_typebox',
  inputSchema: Type.Object({ city: Type.String({ minLength: 2 }), days: Type.Optional(Type.Number()) }),
})

// Plain JSON Schema: jsonSchema<T>() types execute()'s input
@Tool({
  name: 'forecast_json',
  inputSchema: jsonSchema<{ city: string }>({ type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }),
})
```

- Validation runs through the library's own `~standard.validate`, sync or async. Invalid arguments answer the same `INVALID_INPUT` result for every library, each issue with its `path` and `message`.
- `tools/list` lists the library's JSON Schema (`~standard.jsonSchema`). For a schema that gives none, set `inputJsonSchema` (or `outputJsonSchema`); without it the server does not start (`ENTRY_SCHEMA_INVALID`, naming the tool).
- The input's JSON Schema must describe an object, as MCP lists a tool's arguments as an object.
- `execute()` is typed from the schema. A plain JSON Schema gives `Record<string, unknown>` unless wrapped in `jsonSchema<T>()`.
- TypeBox schemas are JSON Schema: they validate through the JSON Schema validator and list without TypeBox's markers. A TypeBox 0.34 schema types `execute()` itself; a TypeBox 1.x (`typebox`) schema carries no value type, so wrap it: `jsonSchema<Static<typeof Forecast>>(Forecast)`.
- With a JSON Schema or a TypeBox schema, a call is refused with `INVALID_INPUT` when its texts would take too long to match with a `pattern` (since 2.0): 200,000,000 steps for all of them together, about a second. Write a pattern so that it can take a text in one way only: `^[^,]+(,[^,]+)*,?$`, not `^([^,]+,?)+$`, which takes one item in many ways. The log names the patterns it finds to be too slow for 1,000 characters at startup, which need not be all of them. A `regex()` of a Zod schema has no such limit: write it with the same care.
- Jobs, agents and a workflow's `inputSchema` take the same schemas.

## Field types

| Want                | Zod                                                                      |
| ------------------- | ------------------------------------------------------------------------ |
| Required string     | `z.string()`                                                             |
| Optional string     | `z.string().optional()`                                                  |
| String with default | `z.string().default('hello')`                                            |
| Bounded number      | `z.number().int().min(1).max(100)`                                       |
| Number with default | `z.number().default(10)`                                                 |
| Enum                | `z.enum(['a', 'b', 'c'])`                                                |
| Array               | `z.array(z.string())`                                                    |
| Nested object       | `z.object({ city: z.string() })` (Zod object **inside** a field is fine) |
| Discriminated union | `z.discriminatedUnion('kind', […])`                                      |
| Date                | `z.string().datetime()` (ISO 8601) or `z.date()`                         |
| URL                 | `z.string().url()`                                                       |
| Email               | `z.string().email()`                                                     |
| Refined             | `z.string().refine((v) => v.length % 2 === 0, 'must be even length')`    |
| Branded             | `z.string().brand<'UserId'>()`                                           |

> Only the **top-level** `inputSchema` must be a raw shape. Nested objects use `z.object({...})` normally.

## Descriptions

Every field should carry `.describe('…')` — it's shown to AI clients in `tools/list`, helping them choose argument values:

```typescript
inputSchema: {
  city: z.string().describe('City name, e.g. "Seattle" or "Tel Aviv"'),
  units: z.enum(['celsius', 'fahrenheit']).default('celsius').describe('Temperature units'),
}
```

## Optional vs default

```typescript
inputSchema: {
  // Required — caller must provide
  query: z.string(),

  // Optional — execute() sees `string | undefined`
  category: z.string().optional(),

  // Optional with default — execute() sees `string` (the default fills in)
  limit: z.number().default(10),
}
```

`tools/list` describes what the caller sends: a field with `.default()` is not listed as required, and a field with `.transform()` is listed by its input type.

## Refinements

For cross-field validation, wrap individual fields:

```typescript
inputSchema: {
  start: z.string().datetime(),
  end: z.string().datetime(),
  // single-field refinements:
  email: z.string().email().refine((v) => v.endsWith('@example.com'), 'must be a corporate email'),
}
```

For cross-field refinements (`start < end`), keep `inputSchema` simple and validate in `execute()`:

```typescript
async execute(input: { start: string; end: string }) {
  if (input.start >= input.end) {
    this.fail(new InvalidInputError('start must be before end'));
  }
  // …
}
```

(Or use a custom `.transform` / `.refine` on a wrapped `z.object({...})` _outside_ `inputSchema` and pass `.shape` — but that's usually overkill.)

## Undeclared arguments

Parsing drops argument keys `inputSchema` does not declare, at any depth (`timeoutMs` sent to a tool that declares `timeoutSec`, `filter.owner`), so the call runs without them. `input.undeclaredKeys` decides whether anyone hears of it. It cascades **Tool > App > server > default**, like `output.undeclaredKeys`.

| `undeclaredKeys` | Effect                                                                                                                                                                                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'strip'`        | Drop them without a word, as up to 1.12 outside development.                                                                                                                                                                                              |
| `'warn'`         | Drop them, log a server warning naming each key once per tool, and end the answer with a text line the model reads: `These arguments are not declared and were ignored: 'timeoutMs' (did you mean 'timeoutSec'?).` The call runs. **Default** since 1.13. |
| `'fail'`         | Refuse the call with `INVALID_INPUT`: `Unknown arguments: 'timeoutMs' (did you mean 'timeoutSec'?)`. `execute()` does not run.                                                                                                                            |

```typescript
// Refuse calls whose arguments the tool does not declare, instead of running them with defaults
@Tool({ name: 'agent_wait', inputSchema: { timeoutSec: z.number().default(45) }, input: { undeclaredKeys: 'fail' } })
class AgentWaitTool extends ToolContext {
  /* … */
}
```

For each undeclared key, the answer's line and the refusal name the closest key declared beside it when one is close enough to be a slip (at most one edit for every two characters of the longer key, compared without case), at any depth: `'timeoutMs' (did you mean 'timeoutSec'?)`, `'filter.stauts' (did you mean 'filter.status'?)`, `'lines[].SKU' (did you mean 'lines[].sku'?)`. The keys beside a nested key are those of every object its schema allows there, below `.optional()`, `.nullable()` and `.default()` and across a union's options. Up to 1.13.1 only a top-level key got a suggestion. Below a field whose schema has a transform (`.transform()`, `z.transform()`, `z.preprocess()`, `.pipe()`) or a `.catch()` fallback the parsed value can differ in shape from what was sent, so only the field itself is checked. The answer's line, the refusal and the server warning name the first 20 undeclared arguments and count the rest, and cut a key longer than 64 characters short. A tool whose input is a JSON Schema (a remote app, the OpenAPI adapter) keeps every argument, so the policy does not apply to it. Up to 1.12 undeclared arguments were dropped without a word, as `'strip'` does. Since 1.13 the default is `'warn'` everywhere: the call runs without them, the answer ends with the line naming them and the server logs each once per tool. Set `'fail'` to refuse such calls, or `'strip'` to keep the 1.12 behaviour.

## Empty input

A no-input tool declares an empty shape:

```typescript
@Tool({
  name: 'ping',
  inputSchema: {},
  outputSchema: 'string',
})
class PingTool extends ToolContext {
  execute(): string {
    return 'pong';
  }
}
```

## Where the validated input lives

After validation, `execute(input)` receives the typed/defaulted input. It's also available via `this.input` if you'd rather:

```typescript
async execute(_input: SearchInput) {
  // these are equivalent:
  const fromArg = _input.query;
  const fromCtx = this.input.query;
}
```

Prefer the parameter — it's typed without needing the `ToolInputOf<>` annotation on `this.input`.

## See also

- [`output-schema.md`](./output-schema.md)
- [`derived-types.md`](./derived-types.md)
- [`rules/input-schema-is-raw-shape.md`](../rules/input-schema-is-raw-shape.md)
