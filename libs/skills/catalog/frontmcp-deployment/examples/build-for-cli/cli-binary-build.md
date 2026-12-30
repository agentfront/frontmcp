---
name: cli-binary-build
reference: build-for-cli
level: basic
description: 'Build a FrontMCP server as a standalone binary using Node.js Single Executable Applications (SEA).'
tags: [deployment, cli, local, node, binary]
features:
  - 'Building a FrontMCP server as a self-contained binary with `--target cli`'
  - 'Using `socketPath` for local communication instead of a TCP port'
  - 'The `--js` flag to produce a bundled JS file without the native binary wrapper'
---

# CLI Binary Build

Build a FrontMCP server as a standalone binary using Node.js Single Executable Applications (SEA).

## Code

```typescript
// src/main.ts
import { App, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'greet',
  description: 'Greet a user by name',
  inputSchema: { name: z.string() },
})
class GreetTool extends ToolContext {
  async execute(input: { name: string }) {
    return { content: [{ type: 'text' as const, text: `Hello, ${input.name}!` }] };
  }
}

@App({ name: 'GreeterApp', tools: [GreetTool] })
class GreeterApp {}

@FrontMcp({
  info: { name: 'greeter-cli', version: '1.0.0' },
  apps: [GreeterApp],
  http: { socketPath: '/tmp/greeter.sock' },
})
export default class GreeterCLI {}
```

```bash
# The commands talk to the server with the MCP client
npm install @modelcontextprotocol/client

# Build the SEA binary (requires Node.js 24+); `greeter-cli` is the name in package.json
frontmcp build --target cli

# Test the binary
./dist/cli/greeter-cli greet --name Ada

# Or build a JS bundle only (no SEA): it needs node_modules
frontmcp build --target cli --js
node dist/cli/greeter-cli-cli.bundle.js greet --name Ada
```

## What This Demonstrates

- Building a FrontMCP server as a self-contained binary with `--target cli`
- Using `socketPath` for local communication instead of a TCP port
- The `--js` flag to produce a bundled JS file without the native binary wrapper

## Related

- See `build-for-cli` for SEA requirements, process management, and system service installation
