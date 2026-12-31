---
name: basic-api-adapter
reference: create-adapter
level: basic
description: 'A minimal adapter that fetches operation definitions from an external API and generates MCP tools.'
tags: [development, adapter, api]
features:
  - 'Extending `DynamicAdapter<TOptions>` with a typed options interface'
  - 'Declaring `options` and setting it in the constructor, as `DynamicAdapter` requires'
  - 'Implementing `fetch()` to return `FrontMcpAdapterResponse`, with each tool built by `tool()`'
  - 'Registering the adapter via the static `init()` method in the `adapters` array'
---

# Basic Dynamic Adapter

A minimal adapter that fetches operation definitions from an external API and generates MCP tools.

## Code

```typescript
// src/adapters/my-api.adapter.ts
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

```typescript
// src/server.ts
import 'reflect-metadata';

import { App, FrontMcp } from '@frontmcp/sdk';

import { MyApiAdapter } from './adapters/my-api.adapter';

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

@FrontMcp({ info: { name: 'my-server', version: '1.0.0' }, apps: [MyApp] })
export default class Server {}
```

## What This Demonstrates

- Extending `DynamicAdapter<TOptions>` with a typed options interface
- Declaring `options` and setting it in the constructor, as `DynamicAdapter` requires
- Implementing `fetch()` to return `FrontMcpAdapterResponse`, with each tool built by `tool()`
- Registering the adapter via the static `init()` method in the `adapters` array

## Related

- See `create-adapter` for namespacing, error handling, and the full adapter response interface
