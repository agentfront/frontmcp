---
name: binary-build-config
reference: production-cli-binary
level: basic
description: 'Shows how to publish a FrontMCP CLI to npm: the package.json `bin` field, the packages it loads, stdio transport, and what the package holds.'
tags: [production, cli, transport, node, binary, config]
features:
  - 'Correct `bin` field in package.json pointing to the built output'
  - 'The packages the program loads in `dependencies`, the MCP client among them'
  - '`--help`, `--version` and a command per tool, which the build generates'
  - 'Serving MCP over stdio with `serve --stdio`, where stdout is the MCP channel'
  - '`files` field excluding source, tests, and config from the published package'
---

# CLI Binary Build and Package Configuration

Shows how to publish a FrontMCP CLI to npm: the package.json `bin` field, the packages it loads, stdio transport, and what the package holds.

## Code

```jsonc
// package.json
{
  "name": "my-mcp-cli",
  "version": "1.0.0",
  "description": "MCP CLI tool for data processing",
  "keywords": ["mcp", "cli", "data-processing"],
  "license": "MIT",

  // Binary entry point
  "bin": {
    "my-mcp-cli": "./dist/cli/my-mcp-cli-cli.bundle.js",
  },

  // Only ship what users need
  "files": ["dist/cli", "README.md", "LICENSE"],

  // Required Node.js version
  "engines": {
    "node": ">=24.0.0",
  },

  "dependencies": {
    "@frontmcp/sdk": "^2.0.0",
    "@modelcontextprotocol/client": "^2.6.0",
    "reflect-metadata": "^0.2.2",
    "zod": "^4.6.1",
  },

  "scripts": {
    "build": "frontmcp build --target cli --js",
    "test": "jest --coverage",
    "prepublishOnly": "npm run build && npm test",
  },
}
```

```typescript
// src/main.ts
import 'reflect-metadata';

import { FrontMcp } from '@frontmcp/sdk';

import { MyApp } from './my.app';

@FrontMcp({
  info: { name: 'my-mcp-cli', version: '1.0.0' },
  apps: [MyApp],
})
export default class CliServer {}
```

```bash
# Build and verify
frontmcp build --target cli --js
npm install -g .

# Verify binary starts quickly
time my-mcp-cli --help    # Should complete in < 500ms
time my-mcp-cli --version # Should complete in < 500ms

# Test stdio transport
echo '{"jsonrpc":"2.0","method":"tools/list","id":1}' | my-mcp-cli serve --stdio
```

## What This Demonstrates

- Correct `bin` field in package.json pointing to the built output
- The packages the program loads in `dependencies`, the MCP client among them
- `--help`, `--version` and a command per tool, which the build generates
- Serving MCP over stdio with `serve --stdio`, where stdout is the MCP channel
- `files` field excluding source, tests, and config from the published package

## Related

- See `production-cli-binary` for the full build and distribution checklist
