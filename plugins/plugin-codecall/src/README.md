# CodeCall Plugin (internal docs)

This document is for **contributors** working on the CodeCall plugin implementation.

For user-facing docs, see the **CodeCall** page in the main FrontMCP documentation (Mintlify).

---

## Overview

**CodeCall** replaces direct MCP tool calls with **code calls**:

- The LLM no longer calls each tool directly.
- Instead, it interacts with a small meta-API:
  - `codecall.search`
  - `codecall.describe`
  - `codecall.execute`
  - (optional) `codecall.invoke` for direct calls without a VM
- The LLM writes **JavaScript execution plans** that run inside an Enclave sandbox (`@enclave-vm/core`) and call real tools through well-defined globals.

Goals:

- Support **dozens or hundreds of tools** (inline + adapters like OpenAPI) without flooding `list_tools`.
- Let the LLM perform:
  - Multi-step workflows.
  - Cross-tool joins and aggregations.
  - Post-processing and custom filtering.
- Enforce safety with:
  - AST validation.
  - CSP-style VM presets.
  - Strict sandboxing (no FS / network / Node builtins).
- Work across **multiple apps** in the same FrontMCP server, with filtering by `appId`.
- Preserve **PII/privacy guarantees** by always going through the normal tool pipeline and plugins.

---

## High-level architecture

1. **Tool indexing**
   - On app/bootstrap, the plugin receives the resolved list of tools (inline + adapters) across all apps.
   - It builds an index containing:
     - `name`
     - `description`
     - `source` (e.g. `inline`, `openapi`)
     - `appId`
     - input schema (`inputSchema`)
     - optional output schema (`outputSchema`)
   - An optional `includeTools` predicate can drop tools from CodeCall entirely: they are left out of the index and refused by describe, execute and invoke.

2. **Modes + metadata**
   - CodeCall has a `mode` that controls:
     - Which tools appear in `list_tools`.
     - Which tools are indexed and callable by CodeCall.
   - Tools are annotated with `codecall` metadata via the `@Tool` decorator.

3. **Multi-app / filter-aware search**
   - `codecall.search` accepts a `filter` object that can include:
     - `appIds` – limit search to one or more apps (e.g. `['user', 'billing']`).
     - Other tags or flags.
   - The LLM can:
     - Search in a single app (e.g. only `user` tools).
     - Search in multiple apps (e.g. join `user` + `billing`).
     - Or omit `appIds` to search across all apps.

4. **`list_tools` interception**
   - CodeCall intercepts tool listing and replaces it with:
     - `codecall.search`
     - `codecall.describe`
     - `codecall.execute`
     - (optionally) `codecall.invoke`
     - plus any tools whose metadata requires them to stay visible.

5. **Search / describe**
   - `codecall.search`:
     - Scores tools against a natural-language query (optionally scoped by `filter`).
     - Returns the top `topK`.
   - `codecall.describe`:
     - Returns JSON-schema-like shapes for selected tools so the LLM can generate valid JS code.

6. **Plan execution**
   - `codecall.execute`:
     - Parses the script into an AST.
     - Validates the AST against security rules (no banned builtins/globals, optional loop ban).
     - Applies a CSP-style VM preset + overrides.
     - Runs the script in Enclave (the `vm.runtime`) with:
       - `callTool`
       - `getTool`
       - `codecallContext`
       - `console`, only with `vm.allowConsole: true`
       - optional `mcpLog` / `mcpNotify`
     - Executes with a timeout.
     - Sends MCP notifications for **each tool call start/end**.
     - Returns a normalized result with a `status` discriminant.

7. **Direct calls (no VM)**
   - If enabled, CodeCall exposes `codecall.invoke`:
     - Calls tools directly via the underlying tool pipeline (no VM, no JS plan).
     - Still uses the same plugin chain, PII behavior, and error model.

8. **Sessions & tool list notifications**
   - If the transport supports **tool list change notifications** and **transport session IDs**:
     - Clients can cache tool descriptions per session.
     - CodeCall can emit “tool list changed” events when relevant tools change.
   - If not supported:
     - Orchestrators should re-run `codecall.describe` before `codecall.execute` when they rely on fresh schemas.

---

## PII, privacy, and plugin chaining

CodeCall **does not bypass** the normal FrontMCP tool lifecycle.

Internally, `callTool(name, input)` inside the VM must delegate to the same
**tool call pipeline** used by direct MCP tool calls. That means:

- Any existing plugins that hook into **tool call lifecycle** (e.g. PII scrubbing,
  masking, audit logging, rate limiting, auth) will still run as usual.
- CodeCall does not introduce extra data paths:
  - The data seen by the VM is exactly what a normal tool call would see
    _after_ all relevant plugins have run.
  - The result that CodeCall returns is equivalent to calling the same tools
    one-by-one outside of CodeCall.

For PII specifically:

- A PII plugin can hook:
  - **Before** tool execution to scrub/mask sensitive fields in the input.
  - **After** tool execution to scrub/mask sensitive data in the output.
- CodeCall’s `callTool` simply calls into the underlying tool call engine.
- Therefore:
  - CodeCall cannot “leak” data that the PII plugin wouldn’t already allow.
  - Any PII redaction/obfuscation logic stays fully in control of the PII plugin.

In other words: CodeCall **reuses** the same tool pipeline; it does not create a new backdoor.

---

## Tool metadata extension

CodeCall extends `@Tool` options by adding a `codecall` section via `declare global`.

Conceptual shape:

```ts
declare global {
  interface ToolOptions {
    codecall?: {
      /**
       * If true, this tool stays visible in list_tools alongside the
       * CodeCall meta-tools, depending on mode.
       */
      visibleInListTools?: boolean;

      /**
       * Enable/disable this tool for CodeCall search/execute.
       *
       * Defaults depend on CodeCall mode:
       *  - 'codecall_only': default true
       *  - 'codecall_opt_in': default false
       *  - 'metadata_driven': default false (must be explicit)
       */
      enabledInCodeCall?: boolean;
    };
  }
}
```

Example tool:

```ts
@Tool({
  name: 'users:list',
  description: 'List users with pagination',
  codecall: {
    enabledInCodeCall: true,
    visibleInListTools: false,
  },
})
export class ListUsersTool {
  // ...
}
```

Implementation detail: ship a `.d.ts` or `types` entry that adds this `codecall` field globally when the package is imported.

---

## Modes

### Type

```ts
export type CodeCallMode = 'codecall_only' | 'codecall_opt_in' | 'metadata_driven';
```

### Semantics & best practices

#### `codecall_only` (recommended default)

**Use when:**

- There are **many tools** (dozens/hundreds).
- You want them **all available via CodeCall**, but **not all listed** in `list_tools`.

**Behavior:**

- `list_tools`:
  - Hide all tools by default.
  - Show tools with `codecall.visibleInListTools === true`.

- Direct `tools/call` from a client:
  - Refused for a hidden tool, with the answer an unknown tool gets (in every mode: whatever CodeCall hides from
    `list_tools` is reached only through CodeCall). CodeCall's own calls and `this.callTool()` still reach it.
  - An app-level plugin judges its app's tools and those of apps without a CodeCall plugin, in `list_tools` and on a
    direct call alike; an app with its own plugin is judged by that plugin.

- CodeCall index:
  - Include all tools by default.
  - Exclude tools if:
    - `includeTools(tool) === false`, or
    - `codecall.enabledInCodeCall === false`.

#### `codecall_opt_in`

**Use when:**

- There is a large toolset but only a **specific subset** should be used via CodeCall.
- You don’t want all tools in the “code surface”.

**Behavior:**

- `list_tools`:
  - Hide all tools by default.
  - Show tools with `codecall.visibleInListTools === true`.

- CodeCall index:
  - Include **only** tools with `codecall.enabledInCodeCall === true`.

#### `metadata_driven`

**Use when:**

- There are **few tools** (≈ up to 10).
- You want to combine **classic tool calls + CodeCall** on the same tools.
- The user is comfortable configuring everything via metadata.

**Behavior:**

- `list_tools`:
  - Show tools with `codecall.visibleInListTools === true`.

- CodeCall index:
  - Include tools with `codecall.enabledInCodeCall === true`.

- No other implicit defaults.

---

## Plugin options

```ts
export interface CodeCallOptions {
  /**
   * How CodeCall hides/shows tools and includes them in the CodeCall index.
   *
   * - 'codecall_only' (default):
   *     Many tools, want them ALL available via CodeCall, but NOT all listed.
   *
   * - 'codecall_opt_in':
   *     Many tools, only SOME should be available via CodeCall (opt-in).
   *
   * - 'metadata_driven':
   *     Few tools (up to ~10), want to mix normal tool calls + CodeCall
   *     and control everything via metadata.
   */
  mode?: CodeCallMode;

  /**
   * Default number of tools returned from `codecall.search`.
   * @default 8
   */
  topK?: number;

  /**
   * Maximum number of tool definitions returned from `codecall.describe`.
   * @default 8
   */
  maxDefinitions?: number;

  /**
   * Optional filter deciding which tools are even *seen* by CodeCall
   * before applying mode/metadata rules. Useful to drop entire groups.
   */
  includeTools?: (tool: {
    name: string;
    appId?: string;
    source?: string;
    description?: string;
    tags?: string[];
  }) => boolean;

  /**
   * Optional "direct call" mode: allow the LLM to call tools through CodeCall
   * **without** writing JavaScript or running a VM.
   *
   * Exposed via the `codecall.invoke` meta-tool.
   */
  directCalls?: {
    /**
     * Enable or disable direct tool calls via CodeCall.
     * @default false
     */
    enabled: boolean;

    /**
     * Optional allowlist of tool names (bare `name` or `<appId>:<name>`) that can be called directly.
     * If omitted, any tool the base policy allows can be invoked.
     */
    allowedTools?: string[];

    /**
     * Optional filter for more advanced policies (e.g. based on appId/tags).
     */
    filter?: (tool: { name: string; appId?: string; source?: string; tags?: string[] }) => boolean;
  };

  /**
   * VM/Enclave configuration and CSP-style policy.
   */
  vm?: {
    /**
     * CSP-like VM preset ('locked_down', 'secure', 'balanced', 'experimental'): the syntax policy and limits.
     * It never chooses the runtime or Enclave's security level (always 'STANDARD').
     * @default 'secure'
     */
    preset?: CodeCallVmPreset;

    /**
     * Where scripts run: 'node-vm' (Enclave on Node's vm module; Enclave's interpreter from @enclave-vm/core/browser
     * in a browser build) or 'interpreter' (Enclave's
     * AgentScript interpreter for Node and Cloudflare Workers with nodejs_compat). Neither is a process boundary.
     * An explicit 'node-vm' is refused in a Cloudflare Workers build. The interpreter needs @enclave-vm/core 2.20.0
     * or later and refuses execution if an older Enclave resolves.
     * @default 'node-vm'
     */
    runtime?: CodeCallVmRuntime;

    timeoutMs?: number;
    allowLoops?: boolean;

    /** Tool calls one script may make: an integer from 1 to 100,000. Defaults vary by preset (secure: 5000). */
    maxToolCalls?: number;

    /**
     * The interpreter's budgets: integers from 1 to the maximum, refused with 'node-vm' except memoryLimitBytes.
     * maxInterpreterSteps: default 1,000,000, max 5,000,000.
     * memoryLimitBytes: default 1 MiB, max 64 MiB (allocation, by the interpreter's estimate, and result size).
     * With 'node-vm' from 1 MiB up: what a script's texts and lists come to together, and its result size; 128 times
     * it for everything a run makes along the way.
     * maxCallDepth: default 256, max 256. maxPendingCalls: default 4096, max 4096.
     */
    maxInterpreterSteps?: number;
    memoryLimitBytes?: number;
    maxCallDepth?: number;
    maxPendingCalls?: number;

    /**
     * The most values a tool result, or the script's return value, may hold: every array item and object key,
     * counted at every depth. A tool result over it fails that call with `RESULT_TOO_LARGE`.
     * @default varies by preset (secure: 2000)
     */
    maxSanitizeProperties?: number;

    disabledBuiltins?: string[];
    disabledGlobals?: string[];
    /**
     * Give scripts `console`: their `console.log/info/warn/error/debug` calls go to the server's logger
     * (`CodeCall:script`). Only an explicit `true` turns it on; no preset does.
     * @default false
     */
    allowConsole?: boolean;

    /**
     * Calls to one tool a script may make within about 2 seconds (`parallel()` calls count);
     * one more stops the script with `[RAPID_ENUMERATION]`. The sandbox's message says "in 5s",
     * but it keeps only the last 2 seconds of calls.
     * @default 30
     */
    rapidEnumerationThreshold?: number;
    /** Per-tool values of `rapidEnumerationThreshold`, by tool name. */
    rapidEnumerationOverrides?: Record<string, number>;
  };

  /**
   * Sidecar configuration for handling large data in AgentScript.
   *
   * The sidecar allows tool results with large string data to be stored
   * separately and accessed via reference tokens, keeping the script
   * size manageable for security validation.
   */
  sidecar?: {
    /**
     * Enable or disable the sidecar feature.
     * @default false
     */
    enabled: boolean;

    /**
     * Maximum total size of all stored references (bytes). Tool calls receive at most twice this for references.
     * @default 16777216 (16 MiB)
     */
    maxTotalSize?: number;

    /**
     * Maximum size of a single reference (bytes), at most maxTotalSize.
     * @default 4194304 (4 MiB)
     */
    maxReferenceSize?: number;

    /**
     * Minimum string size to extract to sidecar (bytes), at most maxReferenceSize.
     * Strings smaller than this stay inline, where the script reads them.
     * @default 1048576 (1 MiB)
     */
    extractionThreshold?: number;

    /**
     * Maximum size when resolving the references of one tool call (bytes).
     * @default 8388608 (8 MiB)
     */
    maxResolvedSize?: number;

    /**
     * Allow string concatenation with reference tokens.
     * Set to false (default) for maximum security - prevents
     * attacks like: ref + "__proto__"
     * @default false
     */
    allowComposites?: boolean;

    /**
     * Maximum script length when sidecar is disabled (characters).
     * If the script exceeds this length and sidecar is disabled,
     * execution fails with ScriptTooLargeError.
     * Set to null to disable the length check.
     * @default 65536 (64KB)
     */
    maxScriptLengthWhenDisabled?: number | null;
  };

  /**
   * Review of each script before it runs and of each call before the tool sees it; off unless set.
   * See "Review stage" below.
   */
  review?: {
    rules?:
      | false
      | {
          inputSchema?: boolean;
          availability?: boolean;
          destructive?: boolean;
          readThenSend?: false | 'needs_changes' | 'denied';
          fanOut?: boolean;
        };
    provider?: { provider: 'openai'; apiKey: string; model: string; baseUrl?: string; timeoutMs?: number };
    reviewer?: (request: ReviewerRequest) => ReviewDecision | Promise<ReviewDecision>;
    policy?: string;
    policyVersion?: string;
    timeoutMs?: number;
    approvalMaxAgeSeconds?: number; // 3600
  };
}
```

Default `mode` should be `'codecall_only'`.

`includeTools` is applied _before_ mode/metadata rules to drop tools entirely from CodeCall.

---

## Sidecar: Handling Large Data

The **sidecar** feature enables CodeCall to handle large tool responses without embedding them directly in the script. This is critical for:

1. **Security**: Keeping script size small for reliable AST validation
2. **Performance**: Avoiding memory pressure from large inline strings
3. **Flexibility**: Allowing tools to return large datasets (API responses, documents, etc.)

### How It Works

```
┌────────────────────────────────────────────────────────────────┐
│  Tool returns large data                                       │
│  "...1MB of text..."                                           │
└────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌────────────────────────────────────────────────────────────────┐
│  Sidecar extracts it: a result that is one large string        │
│  "__ref_abc123" ← stored separately                            │
└────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌────────────────────────────────────────────────────────────────┐
│  Script receives reference token                               │
│  const doc = "__ref_abc123"                                    │
└────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌────────────────────────────────────────────────────────────────┐
│  Passed to a tool, the reference is resolved                   │
│  callTool('docs.save', { doc }) → the tool gets the text       │
└────────────────────────────────────────────────────────────────┘
```

### Enabling Sidecar

```ts
const codecall = new CodeCallPlugin({
  sidecar: {
    enabled: true,
    extractionThreshold: 1024, // Extract strings > 1KB
    maxTotalSize: 10 * 1024 * 1024, // 10MB total storage
    allowComposites: false, // Block ref + "string" (security)
  },
});
```

### Script Length Validation

When sidecar is **disabled**, CodeCall validates script length to prevent DoS attacks via excessively large scripts:

```ts
const codecall = new CodeCallPlugin({
  sidecar: {
    enabled: false,
    maxScriptLengthWhenDisabled: 64 * 1024, // 64KB max (default)
  },
});
```

If a script exceeds this limit, execution fails with `ScriptTooLargeError`:

```ts
// Error: Script length (100000 characters) exceeds maximum allowed length (65536 characters).
// Enable sidecar to handle large data, or reduce script size.
```

Set `maxScriptLengthWhenDisabled: null` to disable the length check entirely (not recommended for untrusted code).

### allowComposites

The `allowComposites` option controls whether reference tokens can be concatenated with strings:

```ts
// When allowComposites: false (default)
const result = ref + '_suffix'; // fails: a reference can't be joined

// When allowComposites: true
const result = ref + '_suffix'; // a tool that gets `result` receives the joined text
```

Keep `allowComposites: false` unless you specifically need string concatenation with large data.

---

## VM presets and security

A preset is CodeCall's syntax policy and limits. It is separate from the runtime (`vm.runtime`), from Enclave's
security level (always `STANDARD`), and from the deployment's process boundary. No preset, and no `vm.runtime`, is
process isolation: both runtimes run scripts in the server's own process. Containing native stderr output or a
process-wide memory failure takes a dedicated, constrained child process or container around the server; a Cloudflare
Worker can forward to such a service, but that is not running the script in the Worker.

### Preset type

```ts
export type CodeCallVmPreset = 'locked_down' | 'secure' | 'balanced' | 'experimental';
```

### Expected behavior (intent)

#### `locked_down`

- Very strict, for sensitive deployments.
- Short `timeoutMs` (~2000).
- `allowLoops: false`.
- `allowConsole: false`.
- Large `disabledBuiltins` and `disabledGlobals` sets.
- Analogy: CSP `default-src 'none'`.

#### `secure` (default)

- Default for untrusted LLM code.
- `timeoutMs` ~3000–4000.
- `allowLoops: false` (forces linear code).
- `allowConsole: false` (set `vm.allowConsole: true` to give scripts `console`).
- `disabledBuiltins`: at least `['eval', 'Function']`.
- `disabledGlobals`: block Node & network, timers (`['require', 'process', 'fetch', 'setTimeout', 'setInterval']`).

#### `balanced`

- More permissive for trusted/internal usage.
- `allowLoops: true`.
- `allowConsole: false` (set `vm.allowConsole: true` to give scripts `console`).
- `disabledBuiltins`: `['eval', 'Function']`.
- `disabledGlobals`: still block Node/network.

#### `experimental`

- For local dev only.
- Higher `timeoutMs`.
- `allowLoops: true`.
- `allowConsole: false` (set `vm.allowConsole: true` to give scripts `console`).
- Minimal blocking (still block `eval`, `Function` at minimum).

No preset gives scripts `console`: only an explicit `vm.allowConsole: true` does. With it, each `console.log`, `info`, `warn`, `error` and `debug` call becomes one line of the server's logger `CodeCall:script` (`log` and `info` at info level). The sandbox bounds each script's console (1000 calls and 1 MB of output; one more call fails the script), and the server writes at most 50 script lines a second across all scripts, dropping the rest of that second's and logging one warning. A logger that fails never reaches the script. Without `vm.allowConsole: true`, a script that uses `console` is refused before it runs; log with `mcpLog(level, message)` instead. Up to 1.11.2 `vm.allowConsole` had no effect, whatever its value.

### Security pipeline

1. **AST validation**
   - Parse `script` to an AST.
   - Reject:
     - Disallowed identifiers (from `disabledBuiltins` / `disabledGlobals`).
     - `Reflect`, `Proxy` and `globalThis`, in every configuration, whatever `disabledBuiltins` and `disabledGlobals` list.
     - Globals AgentScript doesn't have (`WeakMap`, `WeakSet`, `Symbol`, `Promise`, `structuredClone`, ...), named as the script wrote them, with what to use instead. It has `Set`, `Map` and `Error` since Enclave 2.21.
     - Loop nodes (`ForStatement`, `WhileStatement`, `DoWhileStatement`, `ForOfStatement`, `ForInStatement`) if `allowLoops === false`.

   - Happens _before_ any VM execution.

2. **VM configuration**
   - Start from preset defaults.
   - Apply `vm` overrides; the options schema refuses contradictions (an interpreter budget other than
     `memoryLimitBytes` with `'node-vm'`) and values out of range, and the plugin refuses a `vm.runtime` the deployment
     can't run when it starts.
   - Construct the Enclave options with:
     - Globals `callTool`, `getTool`, `codecallContext`, `console` with `vm.allowConsole: true`, optional `mcpLog` / `mcpNotify`.
     - No `require` or other Node internals.

3. **Execution**
   - Run the script in Enclave (`vm.runtime`, default `'node-vm'`) with `timeoutMs` and the tool-call budget.
   - Map outcomes to `CodeCallExecuteResult`:
     - `ok`
     - `syntax_error`
     - `illegal_access`
     - `tool_error`
     - `runtime_error`
     - `timeout`

---

## Meta-tool contracts

### `codecall.search`

- Input: `CodeCallSearchInput`
- Output: `CodeCallSearchResult`

```ts
export type CodeCallSearchInput = {
  query: string;
  topK?: number;
  filter?: {
    appIds?: string[];
    tags?: string[];
    includeOpenApi?: boolean;
    includeInline?: boolean;
  };
};

export type CodeCallSearchResult = {
  tools: {
    name: string;
    description: string;
    appId?: string;
    source?: string;
    score: number;
  }[];
};
```

Requirements:

- Respect global `topK` default + per-call override.
- Use the tool index after `includeTools` and mode/metadata filtering.
- Respect `filter.appIds` to limit by appId when provided.

---

### `codecall.describe`

- Input: `CodeCallDescribeInput`
- Output: `CodeCallDescribeResult`

```ts
export type CodeCallDescribeInput = {
  tools: string[];
  max?: number;
};

export type CodeCallDescribeResult = {
  tools: {
    name: string;
    description: string;
    inputSchema: unknown;
    outputSchema?: unknown | null;
    usageExamples: {
      description: string;
      code: string;
    }[];
  }[];
};
```

Requirements:

- Only describe tools that are currently in the CodeCall index.
- Respect `maxDefinitions` + per-call override `max`.
- Map internal schemas to JSON-schema-like objects in a stable format.
- Return up to 5 `usageExamples` per tool (user-provided examples take priority, then smart-generated examples).

### Example Indexing

Tool examples are indexed for semantic search with enhanced weighting:

- **Example descriptions**: 2x weight in the search index
- **Example input values**: 2x weight (stringified JSON)
- **Tool description**: 1x weight (baseline)

This ensures tools with relevant examples rank higher in search results. Example generation uses smart intent detection based on tool name patterns:

| Pattern          | Intent | Generated Example Style     |
| ---------------- | ------ | --------------------------- |
| `create`, `add`  | create | Creates a new entity        |
| `list`, `all`    | list   | Lists entities with filters |
| `get`, `fetch`   | get    | Gets entity by ID           |
| `update`, `set`  | update | Updates entity fields       |
| `delete`, `rm`   | delete | Deletes entity by ID        |
| `search`, `find` | search | Searches with query         |

User-provided examples (via `@Tool({ examples: [...] })`) always take priority over auto-generated ones.

---

### `codecall.execute`

- Input: `CodeCallExecuteInput`
- Output: `CodeCallExecuteResult`

```ts
export type CodeCallExecuteInput = {
  script: string;
  allowedTools?: string[];
  context?: Record<string, unknown>;
};
```

Inside the VM, injected globals (conceptual):

```ts
declare function callTool<TInput, TResult>(name: string, input: TInput): Promise<TResult>;

declare function getTool(name: string):
  | {
      name: string;
      description?: string;
      inputSchema: Record<string, unknown> | null;
      outputSchema: Record<string, unknown> | null;
    }
  | undefined;

declare const codecallContext: Readonly<Record<string, unknown>>;

/** Only with `vm.allowConsole: true`; each call is one line of the server's logger. */
declare const console: {
  log: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
};

declare function mcpLog(
  level: 'debug' | 'info' | 'warn' | 'error',
  message: string,
  metadata?: Record<string, unknown>,
): void;

declare function mcpNotify(event: string, payload: Record<string, unknown>): void;
```

> `console` exists only with `vm.allowConsole: true`; `mcpLog` and `mcpNotify` may be disabled depending on configuration.

Result type:

```ts
export type CodeCallExecuteResult =
  | {
      status: 'ok';
      result: unknown;
      logs?: string[];
    }
  | {
      status: 'syntax_error';
      error: {
        message: string;
        location?: { line: number; column: number };
      };
    }
  | {
      status: 'illegal_access';
      error: {
        message: string;
        kind: 'IllegalBuiltinAccess' | 'DisallowedGlobal' | string;
      };
    }
  | {
      /**
       * Unhandled error thrown by the user script itself
       * (not tied to a specific tool call).
       */
      status: 'runtime_error';
      error: {
        source: 'script';
        message: string;
        name?: string;
        stack?: string;
      };
    }
  | {
      /**
       * Error thrown while calling a specific tool via callTool().
       * Includes the tool name and its error so the agent/LLM can reason about it.
       */
      status: 'tool_error';
      error: {
        source: 'tool';
        toolName: string;
        message: string;
        code?: string;
      };
    }
  | {
      status: 'timeout';
      error: { message: string };
    }
  // With `review` on:
  | { status: 'needs_changes'; findings: ReviewFinding[] }
  | {
      status: 'needs_approval';
      reason: string;
      approval?: { id: string; toolName?: string; argumentsHash?: string; anyArgumentsId?: string };
      findings?: ReviewFinding[];
    }
  | { status: 'denied'; reason: string; findings?: ReviewFinding[] }
  | { status: 'review_failed'; error: { message: string } };
```

`ReviewFinding` is Enclave's `{ rule, message, location?: { line, column }, suggestion?, toolName? }`. Every variant
also carries `runId` and `trace` when the run has them.

### Review stage

`review` plugs into Enclave's review hooks (`review: { pre, timeoutMs }`, `run(code, handler, { reviewContext })`),
on both runtimes. The code lives in `src/review/`:

- `review-rules.ts`: the built-in rules. At `phase: 'script'` they read Enclave's `analyzeScript` result (tool calls
  with literal arguments, flows from one call's result into another's arguments, loop bounds against the call
  budget); at `phase: 'call'` they read the real arguments. `input-schema-check.ts` checks arguments against the
  tool's JSON Schema (type, enum, `anyOf`/`oneOf`, required names).
- `run-review.ts`: the `pre` hook of one run. The rules answer first; a destructive call goes through the approvals;
  then the server's reviewers (`reviewer`, then `provider`) review the script. A call that needs approval pauses the
  run when it can (`canPause`: the run keeps what a replay needs and its calls so far stay clear of Enclave's
  detectors, see `runs/run-pause.ts`), and an approval then resumes it from that call. Calls still running count for
  it: `runs/run-stops.ts` holds the answer that stops a run until the other calls of a `parallel()` settle, so each is
  recorded and a resume answers it from the record; `pendingCallOf` then checks that every call settled. In a run that cannot pause, a call that needs approval after a tool without
  `readOnlyHint` reached its tool (`effectsSoFar`, from the run's journal; a call reached its tool once the call flow
  called the dispatch context's `beforeExecute`, whatever its error's code says) gets `needs_changes`
  (`approval-after-effects`) instead, since an approval would run the whole script again; a run that could pause at
  the call but was not kept paused (its record did not fit) gets the same answer (`unpausedResultOf`). On a resumed
  run, `runs/run-replay.ts` (`journaledReviewHooks`) gives each replayed call its recorded decision without calling
  the hooks, so neither the rules nor a budget see it again. `reviewOutcomeOf` reads
  `result.review.decisions`, never the error code: on the double VM an uncaught refused call ends as
  `DOUBLE_VM_EXECUTION_ERROR`, and only its error name (`ReviewError`) tells it apart.
- `review.service.ts`: the options, the policy version approvals are bound to, and the reviewers, loaded from
  `@enclave-vm/core/worker` on either runtime (both entries recognize each other's `ReviewerError`).
- `script-tools.ts`: the tools the names in a script reach when `reviewer` or `provider` reads it. An approval of the
  whole script covers them, and `run-review.ts` lets each call run only with the tool its name reached then. Besides
  the calls the analysis lists it has the tools of the namespaces the script mentions, and every tool where the script
  computes a name.
- `review-approvals.ts`: approval ids (`codecall:approval:<sha256 of { scriptHash, toolName, fullName, argumentsHash,
policyVersion }>`, and `{ scriptHash, policyVersion, tools }` for a whole script), read from the Approval plugin's `this.approval` (`Symbol.for('plugin:approval:service')`)
  without depending on the plugin. A grant lets one call run (`metadata.maxCalls` calls; a grant on `anyArgumentsId`
  needs it), counted in `approval-ledger.ts` with an atomic increment per grant; a grant of a whole script is held by
  the first run that finds it. An approval through elicitation is spent by the call it lets run.
- `approval-elicitation.ts`: asking the person when the server enables elicitation and the client declares it. The
  question shows the tool and the canonical JSON of the arguments (or the script) with hidden characters escaped, and
  is not asked when that is longer than 8192 characters. Its input scope (`inApprovalScope`) names the run and ends with
  the approval's id, so an answer that comes with a retry counts for that approval of that run only, also when the
  question's words are others by then (`MrtrExchange.nameQuestion()`), such as the time a budget resets in.
  `codecall.execute` resumes the run from the approved call after each approval (or runs the same script again when
  it could not pause there), up to 5 times.
- `review-invocation.ts`: `codecall.invoke` reviewed as `return await callTool(name, <canonical JSON>)`.

An approval asked for on protocol 2026-07-28 counts once: `tools/call-in-request.ts` starts the run a retry's
`requestState` carries (`{ runId, round, until }`), for `codecall.execute` and `codecall.invoke`, after
`runs/run-starts.ts` claimed that round in the storage of the approval ledger (of the budget store without `review`).
Every state that goes out names a round of its own. A request that comes second, or after `until`, gets a new run id,
under which no answer it brings counts. A call that reached no tool and asked nothing gives its round back. A run that
paused is claimed by its pause instead (`runs/run-record.store.ts`).

What a request carries of a call is settled right before the answer that asks the client goes out
(`MrtrExchange.beforeAsking()`), for every call of the request at once: the next round of one that asked, `{ runId,
ended: true }` for one that ran on an approval or with effects, the round it came with for one that did not start. How
such a call ended is then kept next to the claims (`RunStarts.keepOutcome()`): its answer with the tools it came from,
which the next round gives after `tools/allowed-tools.ts` judged those tools for the caller. A request that asks for
nothing keeps nothing. Each round of a call names its outcome with an id of its own, which its entry in the
`requestState` carries: a round that ends late never answers for a later one.

A request holds one place among those of its caller (`RunStarts.holdPlace()`, up to `runs.maxRecordsPerOwner`), taken
before anyone is asked (`CallInRequest.mayAsk()`) and given up at the request's end (`MrtrExchange.beforeEnd()`) unless
an answer was kept under it. A call that an answer lets go on checks that a memory store has room before it runs
(`CallInRequest.checkAnswerIsKept()`).

A call still at work after `SETTLE_LIMIT_MS` is carried as `{ runId, ended: true, running: true }` when a person
approved it or it reached a tool with effects, and its outcome is kept once it ends; any other one is aborted
(`CallInRequest.abandoned`), reaches no further tool, and the retry runs it again. `codecall.runs` lists the names of
the runs left at work: each call of the next round waits for them before it starts, so a round that ends in
`RUN_STILL_RUNNING` ran nothing.

What a call's tool asks the client is keyed under an input scope of that call: `codecall/<runId>/<position>` for a call
of a script, with the hash of its arguments behind it once a resume corrected them, the scope `this.callTool()` gives
the call for `codecall.invoke`. `MrtrExchange.callScope()` finds the position a script's call asked at by its tool and
arguments, so a script that runs again from its start and makes its calls in another order asks each question once; with
other arguments it is another call. `MrtrExchange.nameOf()` finds the name a run was carried under when the tool that
made the call has other arguments on each run.

The hooks get `{ session, subject, surface }` as `context`. Enclave's reviewers do not pass it on to `reviewer`
(`ReviewerRequest` is `{ code, analysis, policy, tools }`), and keep decisions by the script's digest alone.

### Tool call notifications & error model

#### Automatic notifications for `callTool`

Every `callTool()` invocation should produce MCP notifications so the client/agent can observe:

- **Before** the tool runs:
  - “tool call start” notification:
    - `toolName`
    - `input`
    - `callId` (correlates with end event)

- **After** the tool finishes:
  - “tool call end” notification:
    - `toolName`
    - `input`
    - `callId`
    - `status` (e.g. `"ok"` / `"error"`)
    - optional `durationMs`
    - optional `error` information if it failed

Exact notification shape is defined by the FrontMCP transport, but CodeCall must emit them around each `callTool` execution.

#### Script-driven logging & notifications

CodeCall can expose FrontMCP logging/notification builtins (`mcpLog`, `mcpNotify`) into the VM so the plan itself can decide what to log/notify:

```js
async function main() {
  mcpNotify('step_started', { step: 'load_users' });

  const users = await callTool('users:list', { limit: 100 });

  mcpLog('info', 'Loaded users', { count: users.items.length });

  mcpNotify('step_completed', {
    step: 'load_users',
    count: users.items.length,
  });

  return users.items.map((u) => u.id);
}

return main();
```

These are **thin wrappers** over core logging/notification APIs and must not bypass sandbox constraints. One run of a script writes at most 1 MB with both, data included; the rest is dropped, with one `warn` line that says so, and the script goes on.

#### Error separation: script vs tool

- **Script-level errors**:
  - `status: 'runtime_error'`, `error.source: 'script'`
  - Thrown by user code itself (invalid property access, thrown `Error`, etc.).
  - Not tied to a single tool call.

- **Tool-level errors**:
  - `status: 'tool_error'`, `error.source: 'tool'`
  - Thrown while executing a specific `callTool(toolName, input)`.
  - Include:
    - `toolName`
    - `message` (+ optional `code`). No `details`: the enclave's error data is not sanitized for clients. No `toolInput`: the arguments the tool saw may hold sidecar-resolved data the script never had (the schema keeps the field, deprecated and never set).

The LLM can also wrap `callTool` in `try/catch` inside the plan. If it doesn’t, CodeCall surfaces failures as `tool_error` with enough context for retries.

A failed `callTool` carries one of these codes: `NOT_FOUND` (unknown tool), `VALIDATION` (the input fails the tool's schema), `EXECUTION`, `TIMEOUT` (the tool ran past its `timeout.executeMs`), `ACCESS_DENIED` (the CodeCall policy or the script's `allowedTools` refuses the tool), `RATE_LIMITED` (a rate limit, quota or concurrency limit refused the call), and `RESULT_TOO_LARGE` (the result holds more values than `vm.maxSanitizeProperties` allows). The code comes from the error's type, never from the words of its message. The code is on `error.code` with `{ throwOnError: false }`, on the thrown error, and on `tool_error` when the script doesn't catch it.

The message never carries stack frames or server paths. A tool's `PublicMcpError`, thrown or passed to `this.fail(...)`, reaches the script with its message as written, as an MCP client calling the tool is told. An internal error (a plain `Error`, or an `InternalMcpError` passed to `this.fail(...)`) gets a generic message, such as `Tool "<name>" execution failed`, in every environment, where an MCP client in development is shown the error's own message. Up to 1.15.1 a `PublicMcpError` passed to `this.fail(...)` got that generic message too. Up to 1.11.2 the code was guessed from words in the message, so a tool failing with `User u9 not found` reached the script as `NOT_FOUND` with `Tool "<name>" was not found`, and only `VALIDATION` kept the tool's message.

---

### `codecall.invoke` (direct call, no VM)

If `directCalls.enabled === true`, CodeCall exposes an additional meta-tool such as `codecall.invoke` that allows the LLM to call a tool **without** writing a JavaScript plan.

Type (conceptual):

```ts
export type CodeCallInvokeInput = {
  tool: string;
  input: unknown;
};
```

Behavior:

- Validate that `tool` is allowed by `directCalls` policy.
- Forward the call to the **same tool call pipeline** as normal MCP calls:
  - PII plugin(s)
  - auth / rate limits
  - logging / audit
  - other lifecycle plugins

- No VM is created and no user JS is run.
- With `review` on, the call is reviewed first, as the one-call script it stands for: a refusal is an error result
  whose `structuredContent` is the `codecall.execute` review payload (`needs_changes`, `needs_approval`, `denied`,
  `review_failed`).

Output:

- On success:
  - Return tool result (or a wrapped `{ status: 'ok', result }`).

- On error:
  - If tool is unknown/not allowed:
    - Return a clear error referring to `tool`.

  - If the tool throws:
    - Return a `tool_error`-like shape including:
      - `toolName`
      - `message`
      - optional `code`.

---

## Sessions, caching & tool list notifications

CodeCall should integrate with the surrounding transport protocol:

- With **session IDs + tool list change notifications**:
  - Clients cache search/describe results per session.
  - CodeCall emits notifications when tools relevant to a prior search/describe change.
  - Clients can re-describe only when notified.

- Without notifications:
  - Orchestrators should re-run `codecall.describe` before relying on a tool in `codecall.execute`.

Implementation-specific details (event names, payloads) live in the transport layer, but CodeCall needs hooks to trigger these events.

---

## Dev workflow

Suggested directory:

```text
libs/plugins/src/codecall/
  ├─ index.ts
  ├─ plugin.ts
  ├─ vm/
  │   ├─ presets.ts
  │   ├─ ast-validator.ts
  │   └─ executor.ts
  ├─ types/
  │   └─ codecall.d.ts       # global ToolOptions extension
  ├─ __tests__/
  │   ├─ search.spec.ts
  │   ├─ describe.spec.ts
  │   ├─ execute.spec.ts
  │   ├─ direct-calls.spec.ts
  │   └─ security.spec.ts
  └─ README.md               # this file
```

Typical commands (adapt to repo):

```bash
npx nx test codecall
npx nx lint codecall
```

Testing guidelines:

- **Happy path**:
  - search → describe → execute with valid tools and simple scripts.

- **Error cases**:
  - Script syntax errors.
  - Illegal access (banned globals/builtins).
  - Unknown tool names.
  - Tool-level errors vs script-level errors.
  - Timeout behavior.

- **Mode behavior**:
  - Which tools appear in `list_tools` and search results under each mode.

- **Direct calls**:
  - `codecall.invoke` success + error paths.

- **Security tests**:
  - Attempt access to `process`, `require`, `fetch`, etc.
  - Attempt loops when `allowLoops === false`.
  - Ensure PII plugins still see all inputs/outputs.

---

## Extensibility ideas

Safe extension points:

- Pluggable search strategies (BM25, embeddings).
- More granular tagging/filtering of tools.
- Helper utilities injected as globals (e.g. pagination helpers), guarded by AST + config.
- Per-tenant / per-session VM policies (based on `codecallContext`).
- Future **auth/permissions plugin** that:
  - Detects “authorization required” tool responses.
  - Drives OAuth/permission flows.
  - Retries execution when possible.

Any change that alters the LLM contract (field names, tool names, result shapes) should:

1. Be treated as a breaking change.
2. Update Mintlify docs and this README.
3. Provide migration notes when possible.
