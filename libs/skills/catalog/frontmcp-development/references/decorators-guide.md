---
name: decorators-guide
description: Complete reference for the hierarchical decorator system from @FrontMcp to @Tool
---

# FrontMCP Decorators - Complete Reference

## Architecture Overview

FrontMCP uses a hierarchical decorator system. The nesting order is:

```text
@FrontMcp          (server root)
  +-- @App         (application module)
       +-- @Tool           (MCP tool)
       +-- @Resource       (static MCP resource)
       +-- @ResourceTemplate (parameterized resource)
       +-- @Prompt         (MCP prompt)
       +-- @Agent          (autonomous AI agent)
       +-- @Skill          (knowledge/workflow package)
       +-- @Plugin         (lifecycle plugin)
       +-- @Provider       (DI provider)
       +-- @Adapter        (external source adapter)
       +-- @Job            (long-running job)
       +-- @Workflow       (multi-step workflow)
       +-- @Duty           (recurring work in one process, a provider)
       +-- @Worker         (long-running background process, a provider)
       +-- @HttpRoute      (page, API or SSE view for people)
       +-- @Event          (event type clients subscribe to)
       +-- @Flow           (custom flow)
       +-- @Hook (@Will, @Did, @Stage, @Around, @Finally)
```

---

## When to Use This Skill

### Must Use

- You are building a new FrontMCP server and need to choose the correct decorator for each component
- You are reviewing or debugging decorator configuration and need to verify field names, types, or nesting hierarchy
- You are onboarding to the FrontMCP codebase and need a single reference for the full decorator architecture

### Recommended

- You are adding a new capability (tool, resource, prompt, agent, skill) to an existing server and want to confirm the correct decorator signature
- You are designing a plugin or adapter and need to understand how it integrates with the decorator hierarchy
- You are refactoring an app's module structure and need to verify which decorators belong in `@App` vs `@FrontMcp`

### Skip When

- You only need to write business logic inside an existing tool or resource (see `create-tool` reference)
- You are configuring authentication or session management without changing decorators (see `configure-auth` reference)
- You are working on CI/CD, deployment, or infrastructure that does not involve decorator choices

> **Decision:** Use this skill whenever you need to look up, choose, or validate a FrontMCP decorator -- skip it when the decorator is already chosen and you are only implementing internal logic.

---

## 1. @FrontMcp

**Purpose:** Declares the root MCP server and its global configuration.

**When to use:** Once per server, on the top-level bootstrap class.

**Key fields:**

| Field                 | Description                                                                                                                                                                                                                                                                                                                                                          |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `info`                | `serverInfo` of every `initialize`: `name`, `version`, optional `title` (else the name), `description`, `websiteUrl`, `icons`                                                                                                                                                                                                                                        |
| `instructions?`       | Top-level server-level instructions (system prompt) surfaced in the MCP `initialize` response and the 2026-07-28 `server/discover` result. Combined with the channel hint and the skills line or catalog per `skillsConfig.injectInstructions`; sent by every transport, `createFetchHandler()` and `connect()` included                                             |
| `instructionsBudget?` | Size limits in characters, `{ instructions?, toolDescription? }` (default 1024 each), or `false`. Over a limit the server warns at startup and `frontmcp build` reports it in its manifest lint; an invalid value throws `InvalidDecoratorMetadataError`                                                                                                             |
| `manifest?`           | The `frontmcp.manifest.json` lazy apps (`apps: [{ name, lazy: () => import(...) }]`) are listed from until their first call: a path (relative to the file that declares the server) or the manifest object. Default: the one next to the entry script, where `frontmcp build` writes it                                                                              |
| `enabled?`            | Maps tools, resources, resource templates and prompts to their `enabled` switch in one place: `(entry) => boolean \| EnabledSource \| undefined`, asked once per entry with its `kind`, `name`, `fullName`, `uri`/`uriTemplate`, `owner` and `metadata`. An entry is on only when its own `enabled` and this answer are both on — see `create-tool` → `availability` |
| `apps`                | Array of `@App` classes to mount                                                                                                                                                                                                                                                                                                                                     |
| `serve?`              | Auto-start HTTP server (default: `true`). Set `false` for programmatic usage                                                                                                                                                                                                                                                                                         |
| `splitByApp?`         | If `true`, each app gets its own scope and basePath. Default: `false`                                                                                                                                                                                                                                                                                                |
| `redis?`              | Redis / Upstash connection for sessions, transport persistence, auth tokens                                                                                                                                                                                                                                                                                          |
| `plugins?`            | Global plugins (instantiated per scope)                                                                                                                                                                                                                                                                                                                              |
| `providers?`          | One instance per server, shared by every app and endpoint (`perEndpoint: true` for one per endpoint)                                                                                                                                                                                                                                                                 |
| `tools?`              | Standalone tools (outside apps, merged with app tools)                                                                                                                                                                                                                                                                                                               |
| `resources?`          | Standalone resources (merged with app resources)                                                                                                                                                                                                                                                                                                                     |
| `skills?`             | Standalone skills (merged with app skills)                                                                                                                                                                                                                                                                                                                           |
| `skillsConfig?`       | Skills HTTP endpoints (`/llm.txt`, `/skills`), MCP tool config, `injectInstructions` policy, `SKILL.md` resource annotations, and tamper-evident `audit` log — see `configure-skills-http`                                                                                                                                                                           |
| `transport?`          | Transport preset (`'modern'`, `'legacy'`, `'stateless-api'`, `'full'`) or object                                                                                                                                                                                                                                                                                     |
| `auth?`               | Authentication mode: `'public'`, `'transparent'`, `'local'`, `'remote'`                                                                                                                                                                                                                                                                                              |
| `http?`               | HTTP server options (port, host, cors, socketPath, `forwardHeaders` — request headers besides `x-frontmcp-*` kept in `customHeaders`; `authorization`, `cookie`, `proxy-*`, hop-by-hop and client-address headers such as `x-forwarded-*` are refused at startup)                                                                                                    |
| `output?`             | Output policy for every tool, overridable per `@App` / `@Tool`: `schemaMode`, `undeclaredKeys`, `validateStructuredContent`, `allowNonFinite`, and `budget: { maxBytes, lists? }` (answer budget for tool answers and resource reads) — see `create-tool` → `output-schema`                                                                                          |
| `input?`              | Input policy for every tool, overridable per `@App` / `@Tool`: `undeclaredKeys` (`'strip'` / `'warn'`, the default / `'fail'`) — see `create-tool` → `input-schema`                                                                                                                                                                                                  |
| `clients?`            | Per-client answer shaping keyed by a `clientInfo.name` glob: `structured` (`'both'` \| `'only'` \| `'text'`), `annotations` (`'full'` \| `'no-numbers'`), `instructions` (`'full'` \| `'compact'`) — see `frontmcp-config` → `configure-client-profiles`                                                                                                             |
| `logging?`            | Logging configuration (transports and levels); without `level`, the level `FRONTMCP_LOG_LEVEL` names, else `info` (`warn` in a browser); per-request lines are at `verbose`                                                                                                                                                                                          |
| `elicitation?`        | Enable interactive user input during tool execution                                                                                                                                                                                                                                                                                                                  |
| `sqlite?`             | SQLite storage for local deployments (sessions, events)                                                                                                                                                                                                                                                                                                              |
| `pubsub?`             | Redis pub/sub for distributed resource subscriptions across multiple instances (single-server deployments use in-memory subscriptions; falls back to `redis` config)                                                                                                                                                                                                 |
| `jobs?`               | Background jobs/workflows system (`{ enabled, store? }`)                                                                                                                                                                                                                                                                                                             |
| `flows?`              | `@Flow` classes every scope registers at startup                                                                                                                                                                                                                                                                                                                     |
| `events?`             | MCP Events (`{ enabled?, compat? }`): on once an app declares an `@Event`; `enabled: false` turns them off — see `create-event`                                                                                                                                                                                                                                      |
| `throttle?`           | Server-level guard config (see note below)                                                                                                                                                                                                                                                                                                                           |
| `pagination?`         | List operation pagination (`tools/list` endpoint)                                                                                                                                                                                                                                                                                                                    |
| `offload?`            | Worker-thread pool behind `this.offload()` and `worker: true` resources (Node only): `maxWorkers`, `idleTimeoutMs`, `budgetMs` (30000), `env` (`['NODE_ENV']`) — see `offload-cpu-work`                                                                                                                                                                              |
| `fetch?`              | What `this.fetch()` adds upstream: `forwardCallerTokenTo` / `forwardCustomHeadersTo` origin allow-lists (default: none), `autoInjectTracingHeaders`, `requestTimeout`                                                                                                                                                                                                |
| `ui?`                 | UI rendering config (CDN overrides for widget imports)                                                                                                                                                                                                                                                                                                               |
| `extApps?`            | MCP Apps widget requests on a session: `ui/open-link`, `ui/request-display-mode`, `ui/update-model-context`, `notifications/message` (or the earlier `ui/openLink`, `ui/setDisplayMode`, `ui/updateModelContext`, `ui/log`). `ui/callServerTool` returns the tool's data, no page; a no-result method, `result: {}`                                                  |
| `loader?`             | Default npm/ESM package loader for `App.esm()` / `App.remote()` apps                                                                                                                                                                                                                                                                                                 |
| `registry?`           | MCP Registry listing: `name` (`com.acme/weather`), `description`, `repository`, `publicKey` / `publicKeyEnv`. Serves the domain proof at `/.well-known/mcp-registry-auth`, the SEP-2127 server card at `<entryPath>/server-card` and `/.well-known/ai-catalog.json` — see `frontmcp-deployment`'s `list-in-mcp-registry`                                             |

> **Throttle vs per-tool guards:** Server-level `throttle` is a `GuardConfig` object with `global`, `defaultRateLimit`, `defaultConcurrency`, `defaultTimeout` sub-fields that set server-wide defaults. Tool-level `rateLimit`, `concurrency`, `timeout` fields (on `@Tool`) override these defaults per tool.

```typescript
import { FrontMcp } from '@frontmcp/sdk';

@FrontMcp({
  info: { name: 'my-server', version: '1.0.0' },
  apps: [MainApp],
  transport: 'modern', // Valid presets: 'modern', 'legacy', 'stateless-api', 'full'
  http: { port: 3000 },
  plugins: [RememberPlugin],
  skillsConfig: { enabled: true },
})
class MyServer {}
```

---

## 2. @App

**Purpose:** Groups related tools, resources, prompts, agents, and skills into an application module.

**When to use:** To organize your server into logical modules. Every server has at least one app.

**Key fields:**

| Field            | Description                                                                                                                                                                                                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`           | Application name (unique within server)                                                                                                                                                                                                                                                                                                                                               |
| `description?`   | Human-readable description for docs and UIs                                                                                                                                                                                                                                                                                                                                           |
| `tools?`         | Array of tool classes or function-built tools                                                                                                                                                                                                                                                                                                                                         |
| `resources?`     | Array of resource classes or function-built resources                                                                                                                                                                                                                                                                                                                                 |
| `prompts?`       | Array of prompt classes or function-built prompts                                                                                                                                                                                                                                                                                                                                     |
| `agents?`        | Array of agent classes (each exposed as an `invoke_<id>` tool)                                                                                                                                                                                                                                                                                                                        |
| `skills?`        | Array of skill definitions                                                                                                                                                                                                                                                                                                                                                            |
| `plugins?`       | App-scoped plugins                                                                                                                                                                                                                                                                                                                                                                    |
| `providers?`     | App-scoped DI providers                                                                                                                                                                                                                                                                                                                                                               |
| `authProviders?` | Named auth providers (e.g., GitHub, Google OAuth) separate from `auth`                                                                                                                                                                                                                                                                                                                |
| `adapters?`      | External source adapters (e.g., OpenAPI)                                                                                                                                                                                                                                                                                                                                              |
| `auth?`          | App-level auth; on the shared endpoint checked for each use of the app's entries (tools, resources, prompts, agents, jobs, skills, events) only under a `local`/`remote` server with `incrementalAuth`; a `public`/`static` server refuses a protected app unless it is a `static` app accepting every token the `static` server checks (else use `standalone: true` or `splitByApp`) |
| `standalone?`    | `boolean \| 'includeInParent'` — `true`: isolated scope, excluded. `'includeInParent'`: isolated scope but tools exposed in parent                                                                                                                                                                                                                                                    |
| `jobs?`          | Background job definitions                                                                                                                                                                                                                                                                                                                                                            |
| `workflows?`     | Multi-step workflow definitions                                                                                                                                                                                                                                                                                                                                                       |
| `flows?`         | `@Flow` classes this app registers at startup, with its providers and plugins' hooks                                                                                                                                                                                                                                                                                                  |
| `events?`        | `@Event` classes and `event()` functions clients list with `events/list` and subscribe to                                                                                                                                                                                                                                                                                             |

```typescript
import { App } from '@frontmcp/sdk';

@App({
  name: 'analytics',
  tools: [QueryTool, ReportTool],
  resources: [DashboardResource],
  prompts: [SummaryPrompt],
  providers: [DatabaseProvider],
})
class AnalyticsApp {}
```

---

## 3. @Tool

**Purpose:** Defines an MCP tool that an LLM can invoke to perform actions.

**When to use:** When you need the LLM to execute a function, query data, or trigger side effects.

**Key fields:**

| Field            | Description                                                                                                                                                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`           | Tool name (used in MCP protocol, snake_case)                                                                                                                                                                                        |
| `aliases?`       | Other names `tools/call` and `this.callTool()` accept (an old name after a rename); never listed, and matched before a dotted name is read as `owner.name`                                                                          |
| `description`    | Human-readable description for the LLM                                                                                                                                                                                              |
| `inputSchema`    | Zod raw shape, any Standard Schema or a JSON Schema object defining input parameters                                                                                                                                                |
| `outputSchema?`  | Output type: Zod schema, any Standard Schema, `'string'`, `'image'`, `'audio'`, etc.                                                                                                                                                |
| `annotations?`   | MCP tool annotations (`readOnlyHint`, `destructiveHint`, etc.)                                                                                                                                                                      |
| `icons?`         | Icons `tools/list` shows for the tool (MCP 2025-11-25)                                                                                                                                                                              |
| `_meta?`         | Listed as the tool's `_meta` in `tools/list`; a `ui` tool adds its `ui` keys on top                                                                                                                                                 |
| `tags?`          | Categorization tags for filtering                                                                                                                                                                                                   |
| `visibility?`    | `'hidden'`: left out of `tools/list`, still callable by name; `'internal'`: callable only in-process (`hideFromDiscovery` is removed, BC2-181)                                                                                      |
| `examples?`      | Usage examples: `[{ description, input, output? }]`                                                                                                                                                                                 |
| `authProviders?` | Per-tool auth providers: `['github']` or `[{ name, required?, scopes?, alias? }]` (default `required: true` — a missing required credential aborts the call before `execute()` with `-32001`; `scopes` feed PRM `scopes_supported`) |
| `rateLimit?`     | Rate limiting: `{ maxRequests, windowMs, partitionBy }`                                                                                                                                                                             |
| `concurrency?`   | Concurrency control: `{ maxConcurrent }`                                                                                                                                                                                            |
| `timeout?`       | Execution timeout: `{ executeMs }`                                                                                                                                                                                                  |
| `ui?`            | UI widget configuration for tool rendering                                                                                                                                                                                          |

```typescript
import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'search_users',
  description: 'Search for users by name or email',
  inputSchema: {
    query: z.string().describe('Search query'),
    limit: z.number().optional().default(10),
  },
})
class SearchUsersTool extends ToolContext {
  async execute(input: { query: string; limit: number }) {
    const users = await this.get(UserService).search(input.query, input.limit);
    return { users };
  }
}
```

---

## 4. @Prompt

**Purpose:** Defines an MCP prompt template that generates structured messages for the LLM.

**When to use:** When you want to expose reusable prompt templates with typed arguments.

**Key fields:**

| Field          | Description                                                         |
| -------------- | ------------------------------------------------------------------- |
| `name`         | Prompt name (used in MCP protocol)                                  |
| `title?`       | Human-readable display title for UIs                                |
| `description?` | What this prompt does                                               |
| `arguments?`   | Array of argument definitions (`{ name, description?, required? }`) |
| `icons?`       | Array of Icon objects for UI representation (per MCP spec)          |

```typescript
import { Prompt, PromptContext } from '@frontmcp/sdk';

@Prompt({
  name: 'code_review',
  description: 'Generate a code review for the given code',
  arguments: [
    { name: 'code', description: 'The code to review', required: true },
    { name: 'language', description: 'Programming language' },
  ],
})
class CodeReviewPrompt extends PromptContext {
  // The framework passes prompt arguments as Record<string, string> — all values
  // arrive as strings. Parse/coerce inside execute() if you need other types.
  async execute(args: Record<string, string>) {
    const code = args.code ?? '';
    const language = args.language ?? '';
    return {
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: `Review this ${language} code:\n\n${code}`,
          },
        },
      ],
    };
  }
}
```

---

## 5. @Resource

**Purpose:** Exposes a static MCP resource identified by a fixed URI.

**When to use:** When you need to expose data at a known, unchanging URI (e.g., config files, system status).

**Key fields:**

| Field          | Description                                                                            |
| -------------- | -------------------------------------------------------------------------------------- |
| `name`         | Resource name (used in MCP protocol)                                                   |
| `title?`       | Human-readable display title for UIs                                                   |
| `uri`          | Fixed URI (e.g., `config://app/settings`)                                              |
| `description?` | What this resource provides                                                            |
| `mimeType?`    | Content MIME type (e.g., `application/json`)                                           |
| `icons?`       | Array of Icon objects for UI representation                                            |
| `worker?`      | `true` or `{ budgetMs }`: read in a worker thread (Node only) — see `offload-cpu-work` |

```typescript
import { Resource, ResourceContext } from '@frontmcp/sdk';

@Resource({
  name: 'app_config',
  uri: 'config://app/settings',
  description: 'Current application settings',
  mimeType: 'application/json',
})
class AppConfigResource extends ResourceContext {
  async execute(uri: string) {
    const config = await this.get(ConfigService).getAll();
    return { contents: [{ uri, text: JSON.stringify(config) }] };
  }
}
```

---

## 6. @ResourceTemplate

**Purpose:** Exposes a parameterized MCP resource with URI pattern matching.

**When to use:** When resources are identified by dynamic parameters (e.g., user profiles, documents by ID).

**Key fields:**

| Field          | Description                                                     |
| -------------- | --------------------------------------------------------------- |
| `name`         | Resource template name                                          |
| `title?`       | Human-readable display title for UIs                            |
| `uriTemplate`  | URI template with parameters (e.g., `users://{userId}/profile`) |
| `description?` | What this resource provides                                     |
| `mimeType?`    | Content MIME type                                               |
| `icons?`       | Array of Icon objects for UI representation                     |

```typescript
import { ResourceContext, ResourceTemplate } from '@frontmcp/sdk';

@ResourceTemplate({
  name: 'user_profile',
  uriTemplate: 'users://{userId}/profile',
  description: 'User profile by ID',
  mimeType: 'application/json',
})
class UserProfileResource extends ResourceContext {
  async execute(uri: string, params: { userId: string }) {
    const user = await this.get(UserService).findById(params.userId);
    return { contents: [{ uri, text: JSON.stringify(user) }] };
  }
}
```

---

## 7. @Agent

**Purpose:** Defines an autonomous AI agent that uses LLMs to accomplish tasks, optionally with tools and sub-agents.

**When to use:** When you need an autonomous entity that reasons, plans, and executes multi-step tasks using LLMs.

**Key fields:**

| Field           | Description                                                   |
| --------------- | ------------------------------------------------------------- |
| `name`          | Agent name                                                    |
| `description`   | What this agent does                                          |
| `llm`           | LLM configuration (model, provider, temperature, etc.)        |
| `inputSchema?`  | Zod raw shape, Standard Schema or JSON Schema for agent input |
| `outputSchema?` | Zod or Standard Schema for structured output                  |
| `tools?`        | Tools offered to this agent's model                           |
| `agents?`       | Nested agents, offered to its model as `invoke_<id>`          |
| `exports?`      | `{ resources?, prompts?, providers? }` shared with app        |
| `swarm?`        | Which other agents it can call, and how deep                  |
| `execution?`    | Loop limits, `inheritParentTools`, `inheritPlugins`           |

```typescript
import { Agent, AgentContext, z } from '@frontmcp/sdk';

@Agent({
  name: 'research_agent',
  description: 'Researches topics and produces summaries',
  llm: { model: 'claude-sonnet-4-20250514', provider: 'anthropic' },
  inputSchema: {
    topic: z.string().describe('Topic to research'),
  },
  tools: [WebSearchTool, SummarizeTool],
})
class ResearchAgent extends AgentContext {} // the default execute() runs the LLM loop
```

---

## 8. @Skill

**Purpose:** Packages knowledge, instructions, and tools into a reusable workflow unit that LLMs can discover and follow.

**When to use:** When you want to bundle a set of instructions and tools into a cohesive capability that an LLM can activate.

**Key fields:**

| Field                | Description                                                                    |
| -------------------- | ------------------------------------------------------------------------------ |
| `name`               | Skill name (kebab-case, max 64 chars)                                          |
| `description`        | What this skill enables (max 1024 chars, no HTML/XML)                          |
| `instructions`       | Inline string, `{ file: '...' }`, or `{ url: '...' }`                          |
| `tools?`             | Tool classes, names, or `{ tool/name, purpose?, required? }` refs              |
| `parameters?`        | Input parameters: `[{ name, description?, type?, default? }]`                  |
| `examples?`          | Usage examples: `[{ scenario, parameters?, expectedOutcome? }]`                |
| `visibility?`        | Discovery scope: `'mcp'`, `'http'`, or `'both'` (default: `'both'`)            |
| `toolValidation?`    | `'strict'` \| `'warn'` \| `'ignore'` for missing tool refs (default: `'warn'`) |
| `priority?`          | Search ranking weight (higher = earlier). Default: `0`                         |
| `hideFromDiscovery?` | Hide from search results; still loadable by ID                                 |
| `tags?`              | Tags for categorization and search                                             |
| `license?`           | License identifier (per Agent Skills spec, e.g., `'MIT'`)                      |
| `compatibility?`     | Environment requirements (max 500 chars, e.g., `'Node.js 18+'`)                |
| `specMetadata?`      | Arbitrary key-value map (Agent Skills spec `metadata` field)                   |
| `allowedTools?`      | Client agent tools to pre-approve (Agent Skills spec); the server ignores it   |
| `resources?`         | Bundled dirs: `{ scripts?, references?, assets? }` (Agent Skills spec)         |

`toolValidation: 'strict'` makes the server refuse to start when a referenced tool isn't registered.

```typescript
import { Skill } from '@frontmcp/sdk';

@Skill({
  name: 'code_migration',
  description: 'Guides migration of code between frameworks',
  instructions: `
    1. Analyze the source codebase structure
    2. Identify framework-specific patterns
    3. Generate migration plan
    4. Apply transformations using the provided tools
  `,
  tools: [AnalyzeTool, TransformTool, ValidateTool],
  visibility: 'both',
})
class CodeMigrationSkill {}
```

---

## 9. @Plugin

**Purpose:** Adds lifecycle hooks, DI providers, and context extensions to the server.

**When to use:** When you need cross-cutting concerns (logging, caching, session memory) that span multiple tools.

**Key fields:**

| Field                | Description                                                     |
| -------------------- | --------------------------------------------------------------- |
| `name`               | Plugin name                                                     |
| `providers?`         | DI providers this plugin registers                              |
| `contextExtensions?` | Extensions to add to execution contexts (e.g., `this.remember`) |
| `tools?`             | Tools provided by this plugin                                   |

```typescript
import { Plugin } from '@frontmcp/sdk';

@Plugin({
  name: 'audit-log',
  providers: [AuditLogProvider],
  contextExtensions: [installAuditExtension],
})
class AuditPlugin {}
```

---

## 10. @Adapter

**Purpose:** Integrates an external API or data source, converting it into FrontMCP tools and resources.

**When to use:** When you want to auto-generate MCP tools/resources from an external OpenAPI spec, GraphQL schema, or other source.

**Key fields:**

| Field  | Description  |
| ------ | ------------ |
| `name` | Adapter name |

```typescript
import { Adapter } from '@frontmcp/sdk';

@Adapter({ name: 'github-api' })
class GitHubAdapter {
  async connect() {
    // Load OpenAPI spec and generate tools
  }
}
```

---

## 11. @Provider

**Purpose:** Registers a dependency injection provider in the FrontMCP DI container.

**When to use:** When you need injectable services, configuration, or factories available via `this.get(Token)`.

**Key fields (strict schema — only these are accepted):**

| Field          | Description                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `name?`        | Provider name, shown in logs and errors; defaults to the class name                                                       |
| `id?`          | Optional stable identifier                                                                                                |
| `description?` | Human-readable description                                                                                                |
| `scope?`       | `ProviderScope.GLOBAL` (default) or `ProviderScope.CONTEXT` (`SESSION` and `REQUEST` are deprecated aliases of `CONTEXT`) |

> **Important:** The `@Provider` schema is strict and rejects `token`, `provide`, `useClass`, `useValue`, `useFactory`. There are two real ways to register a provider:
>
> 1. **Class-as-token (preferred for simple cases):** Decorate the class itself with `@Provider`. The class becomes its own DI token — inject it with `this.get(MyClass)`.
> 2. **Factory binding (when you need a token + async construction):** Use the `AsyncProvider({ provide, name, scope, inject, useFactory })` helper instead of the `@Provider` decorator.

**Pattern 1 — Class-as-token (decorator):**

```typescript
import { Provider, ProviderScope } from '@frontmcp/sdk';

@Provider({
  name: 'DatabaseClient',
  scope: ProviderScope.GLOBAL,
})
class DatabaseClient {
  query(sql: string) {
    /* ... */
  }
}

// Use it from a tool:
//   const db = this.get(DatabaseClient);
```

**Pattern 2 — `AsyncProvider` factory (token-based binding):**

```typescript
import { AsyncProvider, ProviderScope } from '@frontmcp/sdk';

export const DatabaseRef = Symbol('Database') as symbol;

export const createDatabaseProvider = AsyncProvider({
  provide: DatabaseRef,
  name: 'DatabaseProvider',
  scope: ProviderScope.GLOBAL,
  inject: () => [] as const,
  useFactory: async () => new DatabaseClient(process.env.DB_URL),
});

// Register the value returned by AsyncProvider in `providers: [createDatabaseProvider]`.
// Inject with `this.get(DatabaseRef)`.
```

---

## 12. @Flow

**Purpose:** Defines a custom request/response flow with a multi-stage processing plan.

**When to use:** When you need complex multi-step request processing beyond simple tool execution (e.g., validation, transformation, approval chains).

**Key fields:**

| Field          | Description                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------- |
| `name`         | Flow name, also declared in `ExtendFlows` so `runFlow()` and `FlowHooksOf()` know its types          |
| `plan`         | Stage names by phase: `{ pre?, execute?, post?, finalize?, error? }`, each a `@Stage` of the class   |
| `inputSchema`  | Zod schema for flow input                                                                            |
| `outputSchema` | Zod schema for flow output                                                                           |
| `access`       | Who the flow runs for: `'authorized'` (a caller the server's auth admitted) or `'public'`. See below |
| `description?` | What the flow does                                                                                   |

```typescript
import { Flow, FlowBase, FlowHooksOf, z, type FlowPlan, type FlowRunOptions } from '@frontmcp/sdk';

const name = 'approval-flow' as const;
const inputSchema = z.object({ action: z.string(), target: z.string() });
const outputSchema = z.object({ approved: z.boolean() });
const stateSchema = z.object({ approved: z.boolean() });
const plan = { pre: ['validate'], execute: ['approve'], finalize: ['finalize'] } as const satisfies FlowPlan<string>;

declare global {
  interface ExtendFlows {
    [name]: FlowRunOptions<ApprovalFlow, typeof plan, typeof inputSchema, typeof outputSchema, typeof stateSchema>;
  }
}

const { Stage } = FlowHooksOf<typeof name>(name);

@Flow({ name, plan, inputSchema, outputSchema, access: 'authorized' })
export default class ApprovalFlow extends FlowBase<typeof name> {
  @Stage('validate')
  async validate() {
    if (!this.rawInput.target) throw new Error('target is required');
  }

  @Stage('approve')
  async approve() {
    this.state.set('approved', this.rawInput.action !== 'delete');
  }

  @Stage('finalize')
  async finalize() {
    if (this.state.approved === undefined) return;
    this.respond({ approved: this.state.approved });
  }
}
```

`finalize` runs after a hook's answer too. A `Will('approve')` hook that answers with `ctx.respond({ approved: true })`
skips `approve`, so `finalize` answers only when `approve` set `approved`: its `respond()` would replace the hook's
answer.

`access` is checked before the first stage. An `'authorized'` flow runs only for a caller the server's auth admitted:

- Over HTTP, `session:verify` must accept the request. `http:request` verifies every MCP request first. A flow that
  serves a request no flow verified yet (one mounted on a route with `middleware`, or a flow such a route runs)
  verifies it itself, and refuses it with `401` (`UnauthorizedError`) or `403` (`INSUFFICIENT_SCOPE`), each with its
  `WWW-Authenticate` challenge. No stage or hook of the flow runs.
- The anonymous callers that public mode and `allowAnonymous` admit are authorized. To require a signed-in caller,
  check `this.context.authInfo` in a stage. `authorities` on the tools, resources and prompts the flow serves restrict
  those entries only: they do not stop a caller from running the flow itself.
- stdio, `connect()`, direct calls, and the work the server starts itself (a scheduled job, a channel notification) are
  the server process's own callers, and are authorized.
- A flow run from another flow, a tool or a job is checked against the caller of the request it runs in.

A `'public'` flow runs for any caller that reaches it. A flow whose metadata lacks `access` at run time (JavaScript) is
`'public'`.

Register a flow in the config. Every scope registers `@FrontMcp({ flows: [ApprovalFlow] })` at startup, after the
built-in flows. `@App({ flows: [ApprovalFlow] })` registers it in the scope that serves the app, as the app's flow:
`this.get()` in a stage finds the app's providers, and the app's plugins' hooks run on it. A flow with `middleware` is
mounted on the HTTP server. Run one with `scope.runFlow(name, input)` or `scope.runFlowForOutput(name, input)`. A
plugin provider that injects `ScopeEntry` can still register one at run time: `await scope.registryFlows(ApprovalFlow)`.

Give it a name of its own: a class registered under the name of a flow another class registered, a built-in one such as
`tools:list-tools` included, is refused with `FlowNameConflictError`, and the registered flow stays (BC2-012).
Registering the same class again is allowed. To change a built-in flow, hook its stages. One flow class declared by two
apps, or by an app and `@FrontMcp({ flows })`, fails startup with `FlowOwnerConflictError`: a flow runs with one owner's
providers and hooks. A lazy app cannot declare flows.

---

## 13. @Job

**Purpose:** Declares a long-running background job.

**When to use:** When you need background processing or deferred work with retries and progress. A job has no
schedule: for recurring work, use `@Duty`.

**Key fields:**

| Field                | Description                                                   |
| -------------------- | ------------------------------------------------------------- |
| `name`               | Job name                                                      |
| `description`        | What the job does                                             |
| `inputSchema`        | Zod raw shape, Standard Schema or JSON Schema for job input   |
| `outputSchema`       | Zod or Standard Schema for job output                         |
| `retry?`             | `{ maxAttempts, backoffMs, backoffMultiplier, maxBackoffMs }` |
| `timeout?`           | Execution timeout in ms                                       |
| `tags?`              | Categorization tags                                           |
| `labels?`            | Key-value labels (e.g., `{ env: 'prod' }`)                    |
| `hideFromDiscovery?` | Hide from job listing                                         |
| `permissions?`       | Access control: `[{ action: 'execute', roles: ['admin'] }]`   |

```typescript
import { Job, JobContext, z } from '@frontmcp/sdk';

@Job({
  name: 'sync_data',
  description: 'Synchronize data from external sources',
  inputSchema: z.object({ source: z.string().describe('Data source to sync') }),
  outputSchema: z.object({ synced: z.number() }),
  retry: { maxAttempts: 3, backoffMs: 1000, backoffMultiplier: 2, maxBackoffMs: 60_000 },
  timeout: 300_000,
})
class SyncDataJob extends JobContext {
  async execute(input: { source: string }) {
    const count = await this.get(SyncService).runFullSync(input.source);
    return { synced: count };
  }
}
```

---

## 14. @Workflow

**Purpose:** Orchestrates a multi-step workflow composed of sequential or parallel steps.

**When to use:** When you need to coordinate multiple jobs or actions in a defined order with error handling and rollback.

**Key fields:**

| Field                | Description                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `name`               | Workflow name                                                                                     |
| `description`        | What this workflow accomplishes                                                                   |
| `steps`              | Array of step definitions (see step fields below)                                                 |
| `trigger?`           | `'manual'` \| `'webhook'` \| `'event'` \| `'schedule'`                                            |
| `webhook?`           | `{ path, secret, methods, maxBodyBytes }` — `secret` required when trigger is `'webhook'`         |
| `event?`             | The event that starts a `trigger: 'event'` workflow (default: its name)                           |
| `schedule?`          | `{ cron, timezone?, input? }` — when a `trigger: 'schedule'` workflow runs; `cron` required       |
| `timeout?`           | Overall workflow timeout in ms                                                                    |
| `maxConcurrency?`    | Maximum parallel step concurrency (default: 5)                                                    |
| `tags?`              | Categorization tags                                                                               |
| `labels?`            | Key-value labels (e.g., `{ env: 'prod' }`)                                                        |
| `hideFromDiscovery?` | Hide from workflow listing                                                                        |
| `permissions?`       | Access control: `[{ action: 'execute', roles: ['admin'] }]`                                       |
| `inputSchema?`       | Zod raw shape, Standard Schema or JSON Schema for the workflow's input, checked when a run starts |
| `outputSchema?`      | Zod schema for workflow output                                                                    |

**Step fields:**

| Step Field         | Description                                                                            |
| ------------------ | -------------------------------------------------------------------------------------- |
| `id`               | Unique step identifier                                                                 |
| `jobName`          | Name of the `@Job` to execute                                                          |
| `input?`           | Static object, or `(steps, workflowInput) => object`; without it, the workflow's input |
| `dependsOn?`       | Array of step IDs that must complete first                                             |
| `condition?`       | `(steps, workflowInput) => boolean` — skip step if returns false                       |
| `continueOnError?` | Continue workflow if this step fails (default: `false`)                                |
| `timeout?`         | Per-step timeout in ms; aborts the job's `this.signal`                                 |
| `retry?`           | Per-step retry config (same shape as `@Job.retry`)                                     |

```typescript
import { Workflow } from '@frontmcp/sdk';

@Workflow({
  name: 'deploy_pipeline',
  description: 'Full deployment pipeline',
  trigger: 'webhook',
  webhook: { path: '/hooks/deploy', secret: process.env.WEBHOOK_SECRET!, methods: ['POST'] },
  timeout: 600_000,
  steps: [
    { id: 'build', jobName: 'build_app', input: { env: 'production' } },
    { id: 'test', jobName: 'run_tests', dependsOn: ['build'] },
    {
      id: 'deploy',
      jobName: 'deploy_app',
      dependsOn: ['test'],
      condition: (steps) => steps.get('test').state === 'completed',
    },
  ],
})
class DeployPipeline {}
```

---

## 15. Hook Decorators (@Will, @Did, @Stage, @Around, @Finally)

**Purpose:** Run logic before, after, around, or as part of a stage of a flow, such as a tool call or a resource read, or after it whatever its outcome.

**When to use:** When you need cross-cutting logic (logging, timing, authorization, caching) around tool calls, resource reads, prompt gets and the other flows.

`@frontmcp/sdk` does not export `Will`, `Did`, `Stage`, `Around` or `Finally` on their own. Take them from the export for the flow you hook (`ToolHook` for `tools:call-tool`, `ResourceHook` for `resources:read-resource`, `PromptHook` for `prompts:get-prompt`, ...) or from `FlowHooksOf('<flow-name>')`. The flow comes from where you take the decorator; the decorator itself takes a **stage** of that flow, such as `'execute'`.

**Variants:**

| Decorator  | Timing        | Description                                                                             |
| ---------- | ------------- | --------------------------------------------------------------------------------------- |
| `@Will`    | Before        | Runs before the stage                                                                   |
| `@Did`     | After success | Runs after the stage succeeds; skipped when it fails                                    |
| `@Stage`   | During        | Runs as part of the stage itself                                                        |
| `@Around`  | Wrapping      | Wraps the stage; `await next()` runs it                                                 |
| `@Finally` | After, always | Runs after the stage whatever its outcome; reads `ctx.error`; cannot change the outcome |

Declare hooks on a `@Plugin` (or a provider) to run them for every tool, resource or prompt of the app it is registered on:

```typescript
import { FlowCtxOf, Plugin, ResourceHook, ToolHook } from '@frontmcp/sdk';

const { Will, Did } = ToolHook;
const { Around } = ResourceHook;

@Plugin({ name: 'audit', description: 'Logs tool calls and times resource reads' })
export class AuditPlugin {
  @Will('execute')
  beforeToolCall(ctx: FlowCtxOf<'tools:call-tool'>) {
    ctx.logger.info(`Calling tool ${ctx.state.required.tool.name}`);
  }

  @Did('execute')
  afterToolCall(ctx: FlowCtxOf<'tools:call-tool'>) {
    const { tool, toolContext } = ctx.state.required;
    ctx.logger.info(`Tool ${tool.name} returned ${JSON.stringify(toolContext.output)}`);
  }

  @Around('execute')
  async timeResourceRead(ctx: FlowCtxOf<'resources:read-resource'>, next: () => Promise<void>) {
    const startedAt = Date.now();
    await next();
    ctx.logger.info(`Read ${ctx.uri} in ${Date.now() - startedAt}ms`);
  }
}
```

Register the plugin in `@App({ plugins: [AuditPlugin] })`, or in `@FrontMcp({ plugins: [AuditPlugin] })` to run its hooks for every app.

A hook method receives the running flow, typed `FlowCtxOf<'<flow-name>'>`. The decorator checks the parameter: the flow's ctx, a structural subset of it, `unknown` or none compiles, and a property the flow does not have (or keeps protected, or of the wrong type) fails to compile (up to 1.10.15 any parameter compiled).

- `ctx.toolName` and `ctx.toolInput` (`tools:call-tool`), `ctx.uri` (`resources:read-resource`) and `ctx.promptName` (`prompts:get-prompt`) name the entry and its input.
- `ctx.resolveResource({ resource, params })` (`resources:read-resource`) hands over the resource an `@Around('findResource')` hook found, its `availableWhen` checked, and `ctx.removeTool(name)` (`tools:list-tools`) leaves a tool out of the listing.
- `ctx.request` holds the request's `sessionId`, `clientInfo`, `metadata` (user agent, client IP, `x-frontmcp-*` headers and those `http.forwardHeaders` keeps) and `protocol`; each is `undefined` when the run has none.
- `ctx.notify.listChanged('tools' | 'resources' | 'prompts')` tells every connected client the list changed.
- `ctx.state` holds the flow's data (for `tools:call-tool`: `input`, `tool`, `toolContext`, ...); `ctx.state.required.<key>` throws when the key is unset.
- `ctx.logger` logs, and `ctx.fail(error)` or `ctx.respond(output)` ends the flow.
- An `@Around` hook also receives `next`, which runs the stage.
- A `@Finally` hook runs when the stage failed too, so close spans, timers and locks there rather than in `@Did`; it reads the failure from `ctx.error`, and its `ctx.respond()`, `ctx.fail()` and throws are logged and ignored.
- `this` is the plugin or provider instance.

A hook declared on a `@Tool`, `@Resource` or `@Prompt` class runs only for that entry, on its context (`this.input`, `this.get()`). See `create-plugin-hooks` for the stages of each flow, `priority`, `filter` and entry-class hooks.

---

## 16. @Duty

**Purpose:** Marks a provider class whose `run()` the server calls every `every`, or at the times of a `cron`
expression, in one process of the machine, the project or the cluster: the one that holds the duty's lease. Another
process takes it over when the holder dies.

**When to use:** When recurring work must not run in every copy of the server (see `create-duty`).

**Key fields:**

| Field       | Description                                                                                                                                                 |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name?`     | Name in logs, in the `/readyz` check `duty:<name>` and in the lease; defaults to the class name                                                             |
| `every`     | Milliseconds, or a duration: `'500ms'`, `'30s'`, `'5m'`, `'1h'`, `'1d'`. One of `every` or `cron`                                                           |
| `cron`      | A cron expression instead of `every`: `'0 9 * * 1-5'`, or six fields with seconds first                                                                     |
| `timezone?` | The IANA time zone `cron` is read in; default `'UTC'`                                                                                                       |
| `scope`     | `'machine'` (one holder per machine), `'workspace'` (one per project root) or `'cluster'` (one among the machines on the server's Redis, which it requires) |
| `leaseMs?`  | How soon another process takes over from a dead holder; default three intervals, 3 s–60 s, or 60 s with `cron`                                              |

```typescript
import { Duty, type DutyRunContext } from '@frontmcp/sdk';

@Duty({ name: 'prune-cache', every: '10m', scope: 'machine' })
class PruneCacheDuty {
  constructor(private readonly cache: CacheStore) {}

  async run({ signal }: DutyRunContext) {
    await this.cache.pruneExpired({ signal });
  }
}

// Register it like a provider: @App({ providers: [CacheStore, PruneCacheDuty] })
```

---

## 17. @HttpRoute

**Purpose:** Serves an HTTP request beside the MCP endpoint, through the hookable `http:route` flow (IP filter, rate
limit, same-origin check on mutations, people or bearer auth, `authorities`), with the app's providers.

**When to use:** A page, JSON API or live SSE view for a person (see `create-http-route`).

**Key fields:**

| Field             | Description                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `method`          | `'GET'`, `'POST'`, `'PUT'`, `'PATCH'` or `'DELETE'`                                           |
| `path`            | Express-style path, or a function returning it at startup                                     |
| `auth?`           | `'people'` (default with `http.auth.people`), `'subject'`, `'bearer'` or `'public'`           |
| `authorities?`    | With `auth: 'bearer'`: a tool's `authorities`, input from the body and the path's parameters  |
| `allowAnonymous?` | With `auth: 'bearer'`: also serve the anonymous callers the server's auth admits (else `401`) |
| `sse?`            | `{ store, topics, coalesceMs?, heartbeatMs? }`: `handle()` is the view, re-sent on each write |

```typescript
import { HttpRoute, HttpRouteContext } from '@frontmcp/sdk';

@HttpRoute({ method: 'GET', path: '/board/:id' })
class BoardPage extends HttpRouteContext {
  async handle() {
    return this.get(BoardService).find(this.params['id']);
  }
}

// Register it on its app: @App({ providers: [BoardService], routes: [BoardPage] })
```

---

## 18. @Event

**Purpose:** Declares an event type clients list with `events/list` and subscribe to (MCP Events, SEP-3415). The class
extends `EventContext`; every method on it is optional.

**When to use:** A client should be told when something happens in your system, without a user asking (see
`create-event`).

**Key fields:**

| Field                | Description                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `name`               | Unique in the server; 1 to 128 characters, no whitespace or control characters                 |
| `description?`       | What the event means and when it fires                                                         |
| `inputSchema?`       | Zod raw shape or `z.object()`: the arguments of a subscription                                 |
| `payloadSchema`      | Zod raw shape or `z.object()`: the `data` of each occurrence                                   |
| `delivery?`          | Restricts the event to `'poll'`, `'push'`, `'webhook'`; default every mode the server performs |
| `authorities?`       | Who may list the event and subscribe to it                                                     |
| `hideFromDiscovery?` | Leaves the event out of `events/list`                                                          |
| `availableWhen?`     | Where the event exists (`runtime`, `os`, `deployment`, `env`, `surface`)                       |
| `ttl?`               | `{ defaultMs?, maxMs? }`: subscription lifetime bounds for this event                          |
| `priority?`          | `'high'`: webhook deliveries start before the subscriber's waiting normal ones                 |
| `channel?`           | `true` or `{ content?, meta? }`: also sends each occurrence to connected Claude Code sessions  |

```typescript
import { Event, EventContext, z } from '@frontmcp/sdk';

@Event({
  name: 'order.created',
  description: 'Fires when an order is placed',
  payloadSchema: { orderId: z.string(), total: z.number() },
})
class OrderCreated extends EventContext {}

// Register it on its app: @App({ events: [OrderCreated] })
```

**Function builder:** `event({ name, payloadSchema, ... })` returns the event without a class.

**Claude Code:** with `channel`, each published occurrence also reaches the open Claude Code sessions as a `<channel>`
tag: the payload as JSON, or what `content(payload)` returns, with `event` and `event_id` attributes. It is not a
delivery mode, and needs no `@Channel` (see `create-event`).

## 19. @Worker

**Purpose:** Marks a provider class whose `run()` the server starts once it serves and keeps running: it is run again
after a wait when it returns or throws, and its `signal` aborts at shutdown. With a `scope` other than `'process'`, one
process holds the worker's lease and runs it, and another takes it over when the holder dies.

**When to use:** When something must stay connected or keep watching for as long as the server runs: a mail connection,
an upstream socket, a queue consumer, a file watcher (see `create-worker`).

**Key fields:**

| Field      | Description                                                                                                                                   |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `name?`    | Name in logs, in the `/readyz` check `worker:<name>` and in the lease; defaults to the class name                                             |
| `scope`    | `'process'` (every server process, no lease), `'machine'`, `'workspace'` or `'cluster'` (one holder; `'cluster'` requires the server's Redis) |
| `restart?` | `false` to run once, or `{ minDelayMs?, maxDelayMs?, factor? }`; default waits of 1 s doubling up to 60 s                                     |
| `leaseMs?` | How soon another process takes over from a dead holder; default 15 s. Not with `scope: 'process'`                                             |

```typescript
import { Worker, type WorkerRunContext } from '@frontmcp/sdk';

@Worker({ name: 'inbox-watcher', scope: 'cluster' })
class InboxWatcher {
  constructor(private readonly mailbox: Mailbox) {}

  async run({ signal }: WorkerRunContext) {
    await this.mailbox.watch({ signal }); // returns when signal aborts
  }
}

// Register it like a provider: @App({ providers: [Mailbox, InboxWatcher] })
```

---

## Quick Reference Table

| Decorator                            | Extends            | Registered In                   | Purpose                  |
| ------------------------------------ | ------------------ | ------------------------------- | ------------------------ |
| `@FrontMcp`                          | -                  | Root                            | Server configuration     |
| `@App`                               | -                  | `@FrontMcp.apps`                | Module grouping          |
| `@Tool`                              | `ToolContext`      | `@App.tools`                    | Executable action        |
| `@Prompt`                            | `PromptContext`    | `@App.prompts`                  | Prompt template          |
| `@Resource`                          | `ResourceContext`  | `@App.resources`                | Static data              |
| `@ResourceTemplate`                  | `ResourceContext`  | `@App.resources`                | Parameterized data       |
| `@Agent`                             | `AgentContext`     | `@App.agents`                   | Autonomous AI agent      |
| `@Skill`                             | -                  | `@App.skills`                   | Knowledge package        |
| `@Plugin`                            | -                  | `@App.plugins`                  | Cross-cutting concern    |
| `@Adapter`                           | -                  | `@App.adapters`                 | External integration     |
| `@Provider`                          | -                  | `@App.providers`                | DI binding               |
| `@Flow`                              | -                  | `@App.flows`, `@FrontMcp.flows` | Custom flow              |
| `@Job`                               | `JobContext`       | `@App.jobs`                     | Background task          |
| `@Workflow`                          | -                  | `@App.workflows`                | Multi-step orchestration |
| `@Duty`                              | -                  | `@App.providers`                | Recurring work           |
| `@Worker`                            | -                  | `@App.providers`                | Long-running process     |
| `@HttpRoute`                         | `HttpRouteContext` | `@App.routes`                   | Page or API for people   |
| `@Event`                             | `EventContext`     | `@App.events`                   | Subscribable event type  |
| `@Will/@Did/@Stage/@Around/@Finally` | -                  | Plugin, provider or entry class | Flow stage hooks         |

---

## Common Patterns

| Pattern                     | Correct                                                                                                                                                                     | Incorrect                                                                                                                                     | Why                                                                                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Grouping tools into modules | Place tools inside `@App({ tools: [...] })`                                                                                                                                 | Register tools directly in `@FrontMcp({ tools: [...] })` for large servers                                                                    | Apps provide logical grouping, scoped providers, and isolation; standalone tools in `@FrontMcp` are only appropriate for small servers or global utilities |
| Exposing data to the LLM    | Use `@Resource` for fixed URIs, `@ResourceTemplate` for parameterized URIs                                                                                                  | Using `@Tool` to return static data that never changes                                                                                        | Resources are the MCP-standard way to expose readable data; tools are for actions with side effects or dynamic computation                                 |
| Cross-cutting concerns      | Create a `@Plugin` with providers and context extensions                                                                                                                    | Adding logging/caching logic directly inside every tool's `execute()` method                                                                  | Plugins centralize shared behavior, reduce duplication, and can be reused across servers                                                                   |
| Background processing       | Use `@Job` for work a client starts, with retries and progress                                                                                                              | Using `setTimeout` or manual polling inside a tool                                                                                            | Jobs track attempts and progress, and are visible in server diagnostics                                                                                    |
| Recurring work              | Use a `@Duty({ every, scope })` or `@Duty({ cron, scope })` provider                                                                                                        | `setInterval()` in a provider, which every copy of the server runs                                                                            | A duty runs in one process of the machine, project or cluster, and another takes over when it exits                                                        |
| Long-running processes      | Use a `@Worker({ scope })` provider whose `run()` ends when `signal` aborts                                                                                                 | An endless loop started in a provider's `onReady()`                                                                                           | A worker is restarted with backoff when it fails, aborted at shutdown, shown in `/readyz`, and can run in one process under a lease                        |
| Multi-step orchestration    | Use `@Workflow` with ordered steps referencing `@Job` classes                                                                                                               | Chaining multiple tool calls manually from the LLM                                                                                            | Workflows provide built-in ordering, error handling, and rollback semantics                                                                                |
| Injecting services          | Decorate a service class with `@Provider({ name, scope })` and inject it via `this.get(MyClass)`, or use `AsyncProvider({ provide, useFactory })` for token-based factories | Passing `useFactory`/`useClass` directly to `@Provider` (the schema is strict and rejects them), or importing singletons / using global state | DI providers support testability, lifecycle management, and per-scope isolation                                                                            |

---

## Verification Checklist

### Structure

- [ ] Server has exactly one `@FrontMcp` decorated class
- [ ] Every `@App` is listed in the `@FrontMcp({ apps: [...] })` array
- [ ] Each tool, resource, prompt, agent, and skill is registered in an `@App` (or in `@FrontMcp` for standalone use)

### Decorator Fields

- [ ] Every `@Tool` has `name`, `description`, and `inputSchema` defined
- [ ] Every `@Resource` has `name` and `uri` with a valid scheme (e.g., `config://`, `file://`)
- [ ] Every `@ResourceTemplate` has `uriTemplate` with `{param}` placeholders matching the `execute(uri, params)` params argument
- [ ] Every `@Prompt` has `name` and at least one argument when it accepts input
- [ ] Every `@Agent` has `name`, `description`, and `llm` configuration

### Inheritance

- [ ] Tool classes extend `ToolContext` and implement `execute()`
- [ ] Prompt classes extend `PromptContext` and implement `execute()`
- [ ] Resource classes extend `ResourceContext` and implement `execute(uri)` (static `@Resource`) or `execute(uri, params)` (template-style `@ResourceTemplate`)
- [ ] Agent classes extend `AgentContext` and implement `execute()`
- [ ] Job classes extend `JobContext` and implement `execute()`

### Hooks

- [ ] Hook decorators come from the flow's export (`ToolHook`, `ResourceHook`, `PromptHook`, ...) or `FlowHooksOf('<flow-name>')`, not from a direct `Will`/`Did` import
- [ ] Each hook decorator gets a stage of its flow (e.g., `'execute'`), not a flow name
- [ ] Hooks are methods of a `@Plugin`, a provider or an entry class, and the plugin is registered in `plugins`
- [ ] `@Around` hooks call `await next()` to continue the chain (unless intentionally short-circuiting)
- [ ] Hooks do not mutate `rawInput` -- use `ctx.state` for flow state

### DI and Plugins

- [ ] `@Provider`-decorated classes use only `name` / `id` / `description` / `scope` (the schema is strict). For factory bindings, use `AsyncProvider({ provide, name, scope, inject, useFactory })` instead of the decorator.
- [ ] Plugins are registered in `@App({ plugins: [...] })` or `@FrontMcp({ plugins: [...] })`
- [ ] Context extensions installed by plugins match the module augmentation declarations

---

## Troubleshooting

| Problem                                              | Cause                                                                                                 | Solution                                                                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Tool does not appear in `tools/list` MCP response    | Tool class is not registered in any `@App({ tools: [...] })` or `@FrontMcp({ tools: [...] })`         | Add the tool class to the `tools` array of the appropriate `@App` or `@FrontMcp` decorator                                          |
| `this.get(Token)` throws `ProviderNotAvailableError` | The provider for that token is not registered or is registered in a different app scope               | Add a `@Provider` for the token in the same `@App` or in `@FrontMcp({ providers: [...] })` for global access                        |
| Resource returns 404 / `ResourceNotFoundError`       | The `uri` in `@Resource` does not match the requested URI, or `uriTemplate` parameters are misaligned | Verify the URI string exactly matches what the client requests; for templates, confirm `{param}` names match                        |
| Hook never fires                                     | The plugin declaring it is not registered, or the decorator comes from another flow's export          | Register the plugin in `plugins`; take the decorators from the hooked flow's export (e.g., `ResourceHook` for resource reads)       |
| Plugin context extension is `undefined` at runtime   | The plugin's `installContextExtension` function was not called, or module augmentation is missing     | Ensure the plugin is registered and its context extension function runs at startup; verify the `declare module` augmentation exists |
| Agent `execute()` returns empty result               | LLM configuration is missing or invalid (wrong model name, missing API key)                           | Verify `llm.model` and `llm.provider` in `@Agent`, and ensure the provider API key is set in environment variables                  |

---

## Examples

| Example                                                                                                        | Level        | Description                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`agent-skill-job-workflow`](../examples/decorators-guide/agent-skill-job-workflow.md)                         | Advanced     | Demonstrates the advanced decorator types: `@Agent` for autonomous AI agents, `@Skill` for knowledge packages, `@Job` for background tasks, and `@Workflow` for multi-step orchestration. |
| [`basic-server-with-app-and-tools`](../examples/decorators-guide/basic-server-with-app-and-tools.md)           | Basic        | Demonstrates the minimal decorator hierarchy to create a working FrontMCP server with one app containing a tool and a resource.                                                           |
| [`multi-app-with-plugins-and-providers`](../examples/decorators-guide/multi-app-with-plugins-and-providers.md) | Intermediate | Demonstrates a server with multiple `@App` modules, a `@Provider` for dependency injection, and a `@Plugin` for cross-cutting concerns.                                                   |

> See all examples in [`examples/decorators-guide/`](../examples/decorators-guide/)

## Reference

- **Official docs:** [FrontMCP Decorators Overview](https://frontmcp.dev/reference/sdk#decorators)
- **Related skills:**
  - `create-tool` -- step-by-step guide for building tools with `@Tool` and `ToolContext`
  - `create-resource` -- patterns for `@Resource` and `@ResourceTemplate` usage
  - `create-plugin` -- creating plugins with `@Plugin`, providers, and context extensions
  - `configure-auth` -- authentication and session configuration (not decorator-focused)
