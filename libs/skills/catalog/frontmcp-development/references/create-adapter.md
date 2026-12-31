---
name: create-adapter
description: Build adapters that generate MCP tools and resources from external sources automatically
---

# Creating Custom Adapters

Build adapters that automatically generate MCP tools, resources, and prompts from external sources — databases, GraphQL schemas, proprietary APIs, or any definition format.

## When to Use This Skill

### Must Use

- Integrating a non-OpenAPI source (GraphQL, gRPC, database schema) that should generate MCP tools automatically
- Building a reusable adapter that converts external definitions into tools, resources, or prompts at startup
- Creating tools dynamically at runtime based on external state or configuration

### Recommended

- Wrapping a proprietary internal API that has its own schema format
- Auto-generating tools from a database schema or config file on server start
- Building an adapter that polls an external source and refreshes tool definitions periodically

### Skip When

- The external API has an OpenAPI/Swagger spec (see `official-adapters`)
- You need cross-cutting middleware behavior like logging or caching (see `create-plugin`)
- You are building a single static tool manually (see `create-tool`)

> **Decision:** Use this skill when you need to auto-generate MCP tools, resources, or prompts from a non-OpenAPI external source by extending `DynamicAdapter`.

## Step 1: Extend DynamicAdapter

```typescript
import { Adapter, DynamicAdapter, tool, z, type FrontMcpAdapterResponse } from '@frontmcp/sdk';

interface MyAdapterOptions {
  endpoint: string;
  apiKey: string;
}

interface Operation {
  name: string;
  description: string;
  params: Record<string, 'string' | 'number' | 'boolean'>;
}

@Adapter({ name: 'my-api', description: 'One tool for each operation of my API' })
export class MyApiAdapter extends DynamicAdapter<MyAdapterOptions> {
  options: { name: string } & MyAdapterOptions;

  constructor(options: { name: string } & MyAdapterOptions) {
    super();
    this.options = options;
  }

  async fetch(): Promise<FrontMcpAdapterResponse> {
    // Fetch the definitions from the external source, once, when the server starts
    const { operations } = (await this.request('/schema')) as { operations: Operation[] };

    // tool() makes a tool the server can register; a plain object is refused at startup
    return {
      tools: operations.map((op) =>
        tool({
          name: `${this.options.name}.${op.name}`,
          description: op.description,
          inputSchema: this.convertParams(op.params),
        })((input) => this.request(`/operations/${encodeURIComponent(op.name)}`, input)),
      ),
    };
  }

  /** The external parameter types as a Zod shape. */
  private convertParams(params: Operation['params']): Record<string, z.ZodType> {
    const types = { string: z.string(), number: z.number(), boolean: z.boolean() };
    return Object.fromEntries(Object.entries(params).map(([name, type]) => [name, types[type]]));
  }

  private async request(path: string, body?: unknown): Promise<unknown> {
    const res = await fetch(`${this.options.endpoint}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${this.options.apiKey}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual', // a redirect is refused as an answer that is not ok
      signal: AbortSignal.timeout(10_000), // the server waits for fetch() when it starts
    });
    if (!res.ok) throw new Error(`${this.options.name}: ${path} answered HTTP ${res.status}`);
    return res.json();
  }
}
```

## Step 2: Register

```typescript
@App({
  name: 'MyApp',
  adapters: [
    MyApiAdapter.init({
      name: 'my-api',
      endpoint: 'https://api.example.com',
      apiKey: process.env.API_KEY!,
    }),
  ],
})
class MyApp {}
```

To serve the adapter's tools, resources and prompts from every app, register it on the server instead with `@FrontMcp({ adapters: [MyApiAdapter.init({ ... })] })`. Like a server-level plugin, each scope (a standalone or `splitByApp` app gets its own) builds its own adapter from the `init()` options and runs `fetch()`; a hand-written `{ provide, useValue }` record is one adapter that every scope shares. Disposing the server calls each adapter's `stopPolling()` and drops its `onUpdate()` subscription. Up to 1.8.7 `@FrontMcp({ adapters })` was silently dropped, and disposing did not stop adapter polling.

## FrontMcpAdapterResponse

The `fetch()` method returns tools, resources, and prompts to register:

```typescript
interface FrontMcpAdapterResponse {
  tools?: ToolType[];
  resources?: ResourceType[];
  prompts?: PromptType[];
}
```

Each entry is what `@App` takes in its own `tools`, `resources` and `prompts`: a decorated class, or what `tool()`, `resource()` or `prompt()` returns. A plain `{ name, description, inputSchema, execute }` object fails startup with an `InvalidEntityError`.

## Static init()

`DynamicAdapter` provides a static `init()` method inherited by all subclasses:

```typescript
// Usage — no manual instantiation needed
const adapter = MyApiAdapter.init({
  name: 'my-api',        // Required: adapter name (used for tool namespacing)
  endpoint: '...',
  apiKey: '...',
});

// Register in @App
@App({ adapters: [adapter] })
```

When the options depend on a provider, use `init({ name, inject, useFactory })`. The factory returns the adapter's **options** (or a promise of them) and the adapter is built from them, named by the `name` given to `init()`:

```typescript
MyApiAdapter.init({
  name: 'my-api',
  inject: () => [ApiConfig] as const,
  useFactory: (config: ApiConfig) => ({ name: 'my-api', endpoint: config.endpoint, apiKey: config.apiKey }),
});
```

`inject` is optional: without it, the factory is called with no arguments. A factory may instead return an adapter instance, used as is when its `options.name` is the `name` given to `init()`; an instance named otherwise, or anything else, fails startup with an `InvalidEntityError`.

## Nx Generator

```bash
nx generate @frontmcp/nx:adapter my-adapter --project=my-app
```

Creates a `DynamicAdapter` subclass in `src/adapters/my-adapter.adapter.ts`.

## Common Patterns

| Pattern                 | Correct                                                                              | Incorrect                                              | Why                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Adapter registration    | `MyAdapter.init({ name: 'my-api', ... })` in `adapters` array                        | `new MyAdapter({ ... })` directly                      | `init()` returns the proper provider entry for DI wiring                           |
| Options                 | Declare `options: { name: string } & MyAdapterOptions` and set it in the constructor | Omitting the constructor                               | `options` is abstract in `DynamicAdapter`: without it, `this.options` is undefined |
| Fetch return type       | `tools: [tool({ name, description, inputSchema })(handler)]`                         | `tools: [{ name, description, inputSchema, execute }]` | A plain object is no tool: startup fails with an `InvalidEntityError`              |
| Tool naming             | Namespace tools: `name: 'my-api.operation-name'`                                     | Flat names without namespace: `name: 'operation-name'` | Namespacing prevents collisions; MCP tool names allow only `A-Z a-z 0-9 _ - .`     |
| Error handling in fetch | Throw descriptive errors with endpoint info                                          | Silently returning empty arrays on failure             | Adapter errors should surface at startup so misconfigurations are caught early     |

## Verification Checklist

### Configuration

- [ ] Adapter class extends `DynamicAdapter<TOptions>`
- [ ] `options` is declared as `{ name: string } & TOptions` and set in the constructor
- [ ] `fetch()` method is implemented and returns `FrontMcpAdapterResponse`
- [ ] Adapter is registered via `.init()` in the `adapters` array of `@App`

### Runtime

- [ ] Generated tools appear in `tools/list` MCP response
- [ ] Tool names are namespaced with the adapter name (e.g., `my-api.operationId`)
- [ ] Generated tools accept valid input and return expected output
- [ ] Adapter fetch errors produce clear startup error messages

## Troubleshooting

| Problem                                    | Cause                                                 | Solution                                                                                                       |
| ------------------------------------------ | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| No tools appear after adapter registration | `fetch()` returns empty `tools` array                 | Verify external source is reachable and response is parsed correctly                                           |
| `Invalid tool` error at startup            | `fetch()` returns plain objects as tools              | Build each one with `tool({ ... })(handler)`                                                                   |
| Tool input validation fails                | `inputSchema` does not match the external parameters  | Check that `convertParams` returns a Zod shape, such as `{ id: z.string() }`, that matches the external schema |
| Duplicate tool name error                  | Multiple adapters produce tools with the same name    | Use unique `name` parameter in `init()` to namespace tools                                                     |
| Adapter not found at runtime               | Registered in wrong `@App` or not in `adapters` array | Ensure `.init()` result is in the `adapters` array of the correct `@App`                                       |

## Examples

| Example                                                                  | Level        | Description                                                                                                             |
| ------------------------------------------------------------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| [`basic-api-adapter`](../examples/create-adapter/basic-api-adapter.md)   | Basic        | A minimal adapter that fetches operation definitions from an external API and generates MCP tools.                      |
| [`namespaced-adapter`](../examples/create-adapter/namespaced-adapter.md) | Intermediate | An adapter that namespaces generated tools to avoid collisions and includes proper error handling for startup failures. |

> See all examples in [`examples/create-adapter/`](../examples/create-adapter/)

## Reference

- [Adapter Documentation](https://frontmcp.dev/reference/sdk/adapter)
- Related skills: `official-adapters`, `create-plugin`, `create-tool`
