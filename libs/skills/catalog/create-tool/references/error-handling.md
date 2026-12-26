---
name: error-handling
description: this.fail('message'), ToolError, MCP error classes, refused() and remedies, the one error contract — when to throw vs fail.
---

# Error handling

## The rule

**Don't `try/catch` around `execute()`** ([rule](../rules/no-try-catch-around-execute.md)). The framework's flow catches exceptions, formats them into proper JSON-RPC errors, runs error hooks, and emits notifications. Wrapping the body defeats all of that.

```typescript
// ❌ swallows the error, breaks the framework's flow
async execute(input: Input) {
  try {
    const result = await someOperation();
    return result;
  } catch (err) {
    this.fail(err instanceof Error ? err : new Error(String(err)));
  }
}

// ✅ let it propagate
async execute(input: Input) {
  return await someOperation();
}
```

## Business-logic errors → `this.fail('message')`, `ToolError` or a FrontMCP error class

For a message the model or the user should read, pass it to `this.fail()` as a string, or throw a `ToolError`. Both are
public: the client reads the message as it is, in production too.

```typescript
import { ToolError } from '@frontmcp/sdk';

async execute(input: { city: string }) {
  const city = await this.findCity(input.city);
  if (!city) this.fail(`City "${input.city}" not found; did you mean ${this.closest(input.city)}?`);
  if (city.quotaUsed) {
    throw new ToolError('Quota for this city is used up', { code: 'CITY_QUOTA', data: { city: city.name } });
  }
  // …
}
```

`this.fail('message')` fails a tool with `_meta.code: 'TOOL_ERROR'` (`RESOURCE_ERROR` in a resource, `PROMPT_ERROR` in
a prompt). `new ToolError(message, { code, data, remedy })` sets its own code, adds `data` to `_meta` (or JSON-RPC
`data`) as it is, and a remedy. Put only what the client may read in `data`.

For the cases FrontMCP has a class for (not-found, permission-denied, invalid-input, conflict, etc.), use
`this.fail(new SomeMcpError(…))`:

```typescript
async execute(input: { id: string }) {
  const record = await this.findRecord(input.id);
  if (!record) {
    this.fail(new ResourceNotFoundError(`record:${input.id}`));
    // ↑ never returns; flow aborts here
  }
  // … keep going with `record` (typed as non-null because fail() doesn't return)
}
```

`this.fail` throws internally and never returns — TypeScript knows it's a `never`-returning method.

## Infrastructure errors → propagate

For errors the framework should handle uniformly (network failure, DB unavailable, timeout), just let them throw. A
plain `Error` (any error that is not FrontMCP's) is answered as the entry's execution error, `TOOL_EXECUTION_ERROR`,
`RESOURCE_READ_ERROR` or `PROMPT_EXECUTION_FAILED`, the same whether it is thrown or passed to `this.fail()`. Its
message is masked in production, because it can carry a database URL or a secret: the client reads `Internal FrontMCP
error. Please contact support with error ID: err_…`. In development the client reads the message itself, with a line
saying production masks it and to use `ToolError` or `this.fail('message')`. The error is logged once, with the same
`errorId` the client sees. A plain error from a hook or a framework stage is `SERVER_ERROR`.

Every FrontMCP error keeps its own code, thrown or passed to `this.fail()`: a `PublicMcpError` (or subclass), an
`InternalMcpError` subclass (masked), a guard error (`CONCURRENCY_LIMIT`, `EXECUTION_TIMEOUT`, ...), an authorities
refusal and an `@frontmcp/auth` error (`AUTH_PROVIDERS_NOT_CONFIGURED`, `VAULT_LOAD_ERROR`, ...; its message is masked
unless the error is public).

A FrontMCP error is recognised by its brand, `Symbol.for('frontmcp.error')` with a string `code`, not by
`instanceof`: an error made by another copy of the SDK (its ESM and CommonJS builds loaded together, or two installed
versions) answers the same. Code that catches errors around entries, such as a hook, can apply the same rules with
predicates from `@frontmcp/sdk`. `isClientFacingError(error)` is true for every FrontMCP error, which passes through
unwrapped. `isMrtrSignal(error)` is true for an `InputRequiredSignal` or a `MissingClientCapabilityError`, so rethrow
them. `toMcpAnswer(error, { method, protocolVersion, stage })` returns the answer a client receives for an error.
A test or a custom transport can read it without a server:

```typescript
import { toMcpAnswer, ToolError } from '@frontmcp/sdk';

const answer = toMcpAnswer(new ToolError('Quota for this city is used up', { code: 'CITY_QUOTA' }), {
  method: 'tools/call',
});
// answer.outcome === 'result'
// answer.result: { isError: true, content: [{ type: 'text', text: 'Quota for this city is used up' }],
//                  _meta: { code: 'CITY_QUOTA', errorId: 'err_…', timestamp: '…' } }
// outside tools/call: { outcome: 'protocol', jsonRpc: { code, message, data }, httpStatus }
```

## MCP error classes

All from `@frontmcp/sdk`. The two roots: `PublicMcpError` (message reaches the client verbatim) and `InternalMcpError` (message is redacted; full details go to logs). `ToolError` is the public error for a message the model should read.

| Class                   | Error code                                        | HTTP | When                                                              |
| ----------------------- | ------------------------------------------------- | ---- | ----------------------------------------------------------------- |
| `PublicMcpError`        | —                                                 | —    | Base for public errors. Subclass for domain-specific cases.       |
| `ToolError`             | `'TOOL_ERROR'` or its own (-32603)                | 400  | A message for the model; `this.fail('message')` makes one         |
| `InternalMcpError`      | —                                                 | —    | Base for redacted infra errors                                    |
| `ResourceNotFoundError` | `'RESOURCE_NOT_FOUND'` (-32002 JSON-RPC)          | 404  | A specific resource doesn't exist                                 |
| `ToolNotFoundError`     | `'TOOL_NOT_FOUND'` (-32602, also in `tools/call`) | 404  | Unknown tool, or one hidden from the caller                       |
| `InvalidInputError`     | `'INVALID_INPUT'`                                 | 400  | Cross-field / business-rule input invalid (Zod handles per-field) |
| `InvalidMethodError`    | `'INVALID_METHOD'`                                | 400  | Wrong protocol method called                                      |
| `UnauthorizedError`     | `'UNAUTHORIZED'` (-32001 JSON-RPC)                | 401  | Missing credentials                                               |
| `EntryUnavailableError` | `'ENTRY_UNAVAILABLE'` (-32003 JSON-RPC)           | 403  | `availableWhen` mismatch at call time                             |
| `EntryUpdatingError`    | `'ENTRY_UPDATING'`                                | 503  | Apps or packages kept changing during the lookup: send it again   |
| `FeatureOffError`       | `'FEATURE_OFF'` (-32003 JSON-RPC)                 | 403  | The tool, resource or prompt's `enabled` is off                   |
| `StaleToolListError`    | `'STALE_TOOL_LIST'` (an `isError` result)         | 409  | A call to a tool the caller's older list named and that is gone   |
| `RateLimitError`        | `'RATE_LIMIT_EXCEEDED'` (-32603), `retryAfterMs`  | 429  | Rate-limit fired                                                  |
| `QuotaExceededError`    | `'QUOTA_EXCEEDED'`                                | 429  | Quota-style limit fired                                           |
| `PayloadTooLargeError`  | `'PAYLOAD_TOO_LARGE'`                             | 413  | Body limit exceeded                                               |

`MCP_ERROR_CODES` is the JSON-RPC numeric-code constant map (`UNAUTHORIZED: -32001`, `RESOURCE_NOT_FOUND: -32002`, `FORBIDDEN: -32003`, `INVALID_PARAMS: -32602`, `INTERNAL_ERROR: -32603`, `MISSING_REQUIRED_CLIENT_CAPABILITY: -32021`, etc.). The classes use string error codes; the numeric codes appear on the JSON-RPC wire response of a request such as `resources/read` or `prompts/get`. `tools/call` answers each of these errors with an `isError: true` result instead, its string code in `_meta.code`, except a class whose `outcome` is `'protocol'` (a missing client capability, `TaskAugmentation*Error`, `PayloadTooLargeError`): those are JSON-RPC errors in `tools/call` too. On protocol 2026-07-28 a missing resource is `-32602`, not `-32002`.

```typescript
import { InvalidInputError, MCP_ERROR_CODES, PublicMcpError, ResourceNotFoundError } from '@frontmcp/sdk';

this.fail(new ResourceNotFoundError(`record:${input.id}`));
this.fail(new InvalidInputError('start must be before end'));
```

## Custom error classes

Subclass `PublicMcpError` for domain-specific errors. The class decides its answer: `code` (`_meta.code` /
`data.code`), `mcpErrorCode` (the JSON-RPC code; without one it comes from the status: 401 `-32001`, 403 `-32003`,
400/404/422 `-32602`, 413 `-32600`, anything else `-32603`), `outcome` (`'result'`, the default, is an `isError`
result in `tools/call`; `'protocol'` a JSON-RPC error) and `publicData()`, the fields the client may read:

```typescript
class QuotaExceededError extends PublicMcpError {
  readonly mcpErrorCode = MCP_ERROR_CODES.INTERNAL_ERROR;

  constructor(public readonly remaining: number) {
    super(`Quota exceeded — ${remaining} requests left in window`, 'QUOTA_EXCEEDED', 429);
  }

  override publicData() {
    return { remaining: this.remaining };
  }
}

// usage
this.fail(new QuotaExceededError(0));
```

`publicData()` is an explicit allow-list: an `isError` result's `_meta` and a JSON-RPC error's `data` carry the same
fields, `code`, `errorId`, `timestamp`, `remedy` when set, plus `publicData()`, and `stack` in development only.
Don't emit a code in `-32020..-32099`: protocol 2026-07-28 reserves it for the MCP specification.

## Refusals that carry a remedy

When the caller can get past a refusal, say how. `refused(message, { code?, status?, remedy? })` builds a `PublicMcpError` (`'REFUSED'` and 403 unless you pass others) whose `remedy` is `{ say, tool?, args? }`: what to do and, when a tool does it, that tool and its arguments.

```typescript
import { refused } from '@frontmcp/sdk';

if (!settings.reviewsEnabled) {
  this.fail(
    refused('Reviews are off', {
      code: 'FEATURE_OFF',
      remedy: { say: 'Turn on Reviews in Settings', tool: 'settings_set', args: { feature: 'reviews' } },
    }),
  );
}
```

| Answer                                                | Where the remedy goes                                                                                                             |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `tools/call` (`isError: true` result)                 | A last line of the text, `To fix: Turn on Reviews in Settings (call settings_set with {"feature":"reviews"})`, and `_meta.remedy` |
| JSON-RPC error (`resources/read`, `prompts/get`, ...) | `data.remedy`                                                                                                                     |

A subclass passes its remedy as the fifth argument of `PublicMcpError`: `super(message, code, status, undefined, { say: '...' })`. Built-in refusals with a remedy: `EntryUnavailableError` names the environment the entry's `availableWhen` asks for (`Run the server where env is production to use this tool.`), the feature-flag plugin's `FEATURE_FLAG_DISABLED` names the flag to turn on, `FEATURE_OFF` carries the remedy of the entry's `EnabledSource`, and `STALE_TOOL_LIST` says to call `tools/list` again (see [`enabled`](./availability.md#enabled--turned-on-and-off-while-sessions-are-live)).

## `PublicMcpError` vs raw `Error`

Outside `tools/call`, each is a JSON-RPC error. Its code in `data.code` depends on the method:

| Throw or `this.fail()`                 | Method           | JSON-RPC error (production)                                                                                             |
| -------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `'Report is archived'` (to `fail`)     | `resources/read` | `{ code: -32603, message: 'Report is archived', data: { code: 'RESOURCE_ERROR', … } }`                                  |
| `'Report is archived'` (to `fail`)     | `prompts/get`    | `{ code: -32603, message: 'Report is archived', data: { code: 'PROMPT_ERROR', … } }`                                    |
| `new PublicMcpError('Quota exceeded')` | either           | `{ code: -32602, message: 'Quota exceeded', data: { code: 'PUBLIC_ERROR', … } }`                                        |
| `new Error('Quota exceeded')`          | `resources/read` | `{ code: -32603, message: 'Internal FrontMCP error. … error ID: err_…', data: { code: 'RESOURCE_READ_ERROR', … } }`     |
| `new Error('Quota exceeded')`          | `prompts/get`    | `{ code: -32603, message: 'Internal FrontMCP error. … error ID: err_…', data: { code: 'PROMPT_EXECUTION_FAILED', … } }` |

`tools/call` answers with an `isError: true` result instead, carrying the same message plus `_meta.code` (`TOOL_ERROR`, `PUBLIC_ERROR`, `TOOL_EXECUTION_ERROR`) and `_meta.errorId`. The error's `data` always carries `code`, `errorId` and `timestamp`. The JSON-RPC code comes from the class's `toJsonRpcError()`, else its `mcpErrorCode`, else its `statusCode`.

Every path answers the same way: `tools/call`, `resources/read`, `prompts/get`, the list and completion methods, `tasks/*`, `skills/*`, `events/*` and the 2026-07-28 dispatcher. In production a plain `Error`'s message is **masked** on all of them. For anything the client should read, use `this.fail('message')`, `ToolError`, `PublicMcpError` or a subclass.

### A tool that runs as a task

A tool that runs as a task (`execution.taskSupport`) stores exactly the answer an inline call gets, so `this.fail()` and a thrown `PublicMcpError` keep their message and code, a raw `Error` is masked in the task too, and a missing client capability is stored as `-32021`. Where a client reads that answer depends on the protocol:

| Protocol     | The task's status                                                               | The answer                                                                                                |
| ------------ | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `2025-11-25` | `tasks/get`: `failed` for an `isError` result or a JSON-RPC error               | `tasks/result`: the `isError` result, or the JSON-RPC error                                               |
| `2026-07-28` | `tasks/get`: `completed` for an `isError` result, `failed` for a JSON-RPC error | `tasks/get` too: `result` holds the `isError` result, `error` the JSON-RPC error (`tasks/result` is gone) |

### A job or workflow run

The `error: { name, message }` that `get_job_status` and `get_workflow_status` return follows the same rule (BC2-283): a public error keeps its message, and in production any other error's message is an error ID, under which the server's log has it.

## A failure the caller reads as structured content

`this.fail()` answers with text only. When a failed call should keep its structured result, so the model or a script
reads the same fields a success has, return a complete `CallToolResult` with `isError: true`. The flow sends it as it
is, without checking it against the `outputSchema`, and `execute()` may declare it next to the output type:

```typescript
import { type CallToolResult } from '@frontmcp/sdk';

@Tool({ name: 'import_rows', inputSchema, outputSchema: { imported: z.number(), error: z.string().optional() } })
class ImportRowsTool extends ToolContext {
  async execute(input: { rows: string[] }): Promise<{ imported: number } | CallToolResult> {
    const failedAt = input.rows.findIndex((row) => row.trim() === '');
    if (failedAt === -1) return { imported: input.rows.length };
    const output = { imported: failedAt, error: `row ${failedAt} is empty` };
    return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output, isError: true };
  }
}
```

Keep `structuredContent` valid for the `outputSchema`: a client that lists it may still check it. A generated CLI
exits 1 for an `isError` result. Up to 1.11.0, `@Tool` refused a `CallToolResult` return type on a tool with an
`outputSchema`, though the flow already sent one as it is.

## Non-null assertions are forbidden

```typescript
// ❌ masks failures
const rec = this.defs.get(token)!;

// ✅ proper handling
const rec = this.defs.get(token);
if (!rec) this.fail(new ResourceNotFoundError(`def:${token}`));
```

## See also

- [`rules/no-try-catch-around-execute.md`](../rules/no-try-catch-around-execute.md)
- [`rules/use-this-fail-for-business-errors.md`](../rules/use-this-fail-for-business-errors.md)
- [`execution-context.md`](./execution-context.md)
