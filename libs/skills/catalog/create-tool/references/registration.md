---
name: registration
description: '@App({ tools }) vs @FrontMcp({ tools }), file-based registration with @App({ discover }), multi-app composition.'
---

# Registering tools

## Best practice — register in `@App`

```typescript
// src/apps/main/index.ts
import { App } from '@frontmcp/sdk';

import { AddNumbersTool, GreetUserTool, SearchDocumentsTool } from './tools';

@App({
  name: 'main',
  tools: [GreetUserTool, SearchDocumentsTool, AddNumbersTool],
})
export class MainApp {}
```

```typescript
// src/main.ts
import { FrontMcp } from '@frontmcp/sdk';

import { MainApp } from './apps/main';

@FrontMcp({
  info: { name: 'demo', version: '1.0.0' },
  apps: [MainApp],
})
export default class DemoServer {}
```

Apps provide:

- **Modularity** — each app is a self-contained surface; you can install / uninstall / disable apps without touching the others.
- **Per-app auth** — different apps can use different `auth: { mode: 'public' | 'transparent' | 'local' | 'remote' }`.
- **Per-app providers** — DI tokens registered in `@App({ providers })` are visible only to tools in that app.
- **Per-app lifecycle hooks** — `onAppStart`, `onAppStop`, etc.

## File-based registration — `@App({ discover })`

Adding a tool can mean adding a file, with no list to edit. Turn it on in `frontmcp.config.ts`:

```typescript
export default defineConfig({
  name: 'demo',
  deployments: [{ target: 'node' }],
  discover: true, // or { tools: 'src/tools', resources: 'src/resources', prompts: 'src/prompts', out: 'src/discovered.generated.ts' }
});
```

`frontmcp discover` (also run by `frontmcp dev`, `build` and `test`, and on every file added or removed while
`dev`, `dev --stdio` or `test --watch` runs, including in a folder created after the start) writes
`src/discovered.generated.ts`: one static import per file, in path order. Pass it to the app:

```typescript
import { App } from '@frontmcp/sdk';

import { discovered } from './discovered.generated';

@App({ name: 'main', discover: discovered })
export class MainApp {}
```

- Each file's **default export** is the entry: a `@Tool` class or a `tool()` function under `tools`, a `@Resource` /
  `@ResourceTemplate` under `resources`, a `@Prompt` under `prompts`. Files ending `.spec.*`, `.test.*`, `.d.ts`, named
  `index.*` or starting with `_`, and `__tests__` folders are skipped.
- An entry listed in `tools`, `resources` or `prompts` wins over a discovered one with the same name.
- Two discovered files with one name stop the server with `DISCOVERED_ENTRY_CONFLICT`, naming both files, unless an
  entry listed in the app has that name. A file whose default export is not of its folder stops it with
  `INVALID_DISCOVERED_ENTRY`. A resource is named by its `uri`, a resource template by its `uriTemplate`.
- The generated file is plain imports, so every build target bundles it. Commit it, and run `frontmcp discover --check`
  in CI to fail when it is out of date.
- The generated file is never discovered itself, even when `out` is inside a discovered folder.
- `frontmcp create my-app --discover` scaffolds this layout. In Nx, `frontmcp create my-ws --nx --discover` or
  `nx g @frontmcp/nx:app my-app --discover` writes it into the app, with `frontmcp.config.ts` beside `project.json`;
  `nx dev`, `nx build` and `nx test` regenerate the file.

## Escape hatch — top-level `@FrontMcp({ tools })`

For single-app servers, you can register tools directly on `@FrontMcp` instead of declaring an `@App`:

```typescript
@FrontMcp({
  info: { name: 'demo', version: '1.0.0' },
  tools: [GreetUserTool, SearchDocumentsTool],
})
export default class DemoServer {}
```

`@FrontMcp` accepts the same arrays as `@App`: `tools`, `resources`, `prompts`, `providers`, `plugins`, `jobs`, `channels`, `authorities`, `skills`.

Use this for prototypes / very small servers. Promote to an `@App` as soon as you want any of the per-app benefits above.

See [`rules/register-in-app.md`](../rules/register-in-app.md).

## Multi-app composition

Real-world servers have multiple apps. Each app owns its own tools, providers, and (optionally) auth mode:

```typescript
@FrontMcp({
  info: { name: 'company-mcp', version: '1.0.0' },
  apps: [PublicApp, AuthenticatedApp, AdminApp],
})
export default class CompanyServer {}

@App({
  name: 'public',
  auth: { mode: 'public', anonymousScopes: ['read:public'] },
  tools: [SearchPublicDocsTool],
})
class PublicApp {}

@App({
  name: 'authenticated',
  auth: { mode: 'remote', clientId: process.env.OAUTH_CLIENT_ID },
  tools: [GetMyProfileTool, UpdateMyProfileTool],
})
class AuthenticatedApp {}

@App({
  name: 'admin',
  auth: { mode: 'remote', requiredScopes: ['admin'] },
  tools: [DeleteUserTool, GrantRoleTool],
})
class AdminApp {}
```

Tool names must be unique **across the whole server** — even though they live in different apps. The tool name is the lookup key in `tools/call`.

## Tool sharing across apps

Same tool registered in two apps:

```typescript
@App({ name: 'public',        tools: [SearchTool] })
@App({ name: 'authenticated', tools: [SearchTool] })
```

This is fine — the tool instance is constructed per-scope. Each app sees its own. But you'll want different names if the auth posture differs:

```typescript
@App({ name: 'public',        tools: [SearchPublicTool] })
@App({ name: 'authenticated', tools: [SearchPrivateTool] })
```

## Conditional registration

For tools that should only register in certain envs:

```typescript
@App({
  name: 'main',
  tools: [
    GreetUserTool,
    ...(process.env.NODE_ENV !== 'production' ? [DebugTool] : []),
  ],
})
```

Better — use `availableWhen: { env: ['development', 'test'] }` on the tool itself. Same effect, plus the constraint is self-documenting on the tool.

## See also

- [`rules/register-in-app.md`](../rules/register-in-app.md)
- [`availability.md`](./availability.md)
- `architecture` skill — multi-app patterns, module boundaries, scope / DI tokens
