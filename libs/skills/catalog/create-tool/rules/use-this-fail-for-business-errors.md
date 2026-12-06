---
name: use-this-fail-for-business-errors
constraint: "`this.fail('message')`, `ToolError` or `this.fail(new SomeMcpError(...))` for business-logic errors — never raw `throw new Error(...)` or `this.fail(new Error(...))`."
severity: required
---

# Rule: `this.fail` for business errors, not raw `throw`

## The rule

For errors the user / agent should see (not-found, permission-denied, invalid-input, conflict, etc.), use `this.fail('message')`, `throw new ToolError(message, { code, data })`, or `this.fail(new SomeMcpError(...))`. Never `throw new Error(...)` or `this.fail(new Error(...))` for them: a plain `Error`'s message is MASKED in production, thrown or passed to `this.fail()` alike.

## Good

```typescript
import { PublicMcpError, ResourceNotFoundError, ToolError } from '@frontmcp/sdk';

async execute(input: { id: string }) {
  const record = await this.findRecord(input.id);
  if (!record) {
    this.fail(new ResourceNotFoundError(`record:${input.id}`)); // -32002, message reaches client
  }

  if (record.archived) {
    this.fail(`Record ${input.id} is archived; restore it with restore_record first`); // TOOL_ERROR, public
  }

  if (record.locked) {
    throw new ToolError('Record is locked by another edit', { code: 'RECORD_LOCKED', data: { id: input.id } });
  }

  if (record.tenantId !== this.auth.claims['tenantId']) {
    this.fail(new PublicMcpError('Access denied')); // generic public message
  }

  // …
}
```

## Bad

```typescript
// ❌ raw Error — message MASKED in production before reaching the client
async execute(input: { id: string }) {
  const record = await this.findRecord(input.id);
  if (!record) {
    throw new Error(`record:${input.id} not found`); // TOOL_EXECUTION_ERROR: "Internal FrontMCP error … error ID: err_…"
  }
  if (record.archived) {
    this.fail(new Error('Record is archived')); // the same: TOOL_EXECUTION_ERROR, masked
  }
}
```

## Why

| You throw or pass to `this.fail()`     | `tools/call` answer (production)                                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `'Quota exceeded'` (to `this.fail`)    | `isError` result, text `Quota exceeded`, `_meta.code: 'TOOL_ERROR'`                                                                      |
| `new ToolError('Quota exceeded')`      | the same                                                                                                                                 |
| `new ResourceNotFoundError('user:42')` | `isError` result, `_meta.code: 'RESOURCE_NOT_FOUND'` (from `resources/read`: `-32002` up to protocol 2025-11-25, `-32602` on 2026-07-28) |
| `new Error('Quota exceeded')`          | `isError` result, `_meta.code: 'TOOL_EXECUTION_ERROR'`, text **masked**                                                                  |

Raw `Error`s are treated as potentially-sensitive infrastructure errors. The framework MASKS the message before the client sees it in production (to avoid leaking stack traces, database URLs, env vars, etc.); in development it shows the message with a hint to use `ToolError`. A string passed to `this.fail()`, `ToolError` and `PublicMcpError` (and subclasses) explicitly opt the message into the response.

## Common error classes

| Class                            | Error code                               | HTTP        | Use for                                                                    |
| -------------------------------- | ---------------------------------------- | ----------- | -------------------------------------------------------------------------- |
| `ToolError`                      | `'TOOL_ERROR'` or the `code` you pass    | 400         | A message for the model, with optional `data` and `remedy`                 |
| `PublicMcpError`                 | —                                        | —           | Base. Subclass for domain-specific public errors                           |
| `ResourceNotFoundError`          | `'RESOURCE_NOT_FOUND'` (-32002 JSON-RPC) | 404         | "Thing doesn't exist"                                                      |
| `InvalidInputError`              | `'INVALID_INPUT'`                        | 400         | Cross-field / business-rule input validation (Zod handles per-field shape) |
| `UnauthorizedError`              | `'UNAUTHORIZED'` (-32001 JSON-RPC)       | 401         | Missing credentials                                                        |
| `RateLimitError`                 | `'RATE_LIMIT_EXCEEDED'`                  | 429         | Rate-limit fired                                                           |
| Custom `PublicMcpError` subclass | your choice                              | your choice | Domain-specific errors with structured `data`                              |

## When to throw raw `Error` (or just let it propagate)

For **infrastructure errors** that genuinely should be masked — network failure, DB unavailable, file-system error. Don't catch them; just let them propagate. The framework answers them as `TOOL_EXECUTION_ERROR` (`RESOURCE_READ_ERROR`, `PROMPT_EXECUTION_FAILED`) with the message masked in production, and logs the original once, with the error ID the client sees.

## Verification

```bash
# Find raw `throw new Error(...)` inside tool execute() bodies
grep -rE 'throw new Error\(' src/**/*.tool.ts
# Should match few or none — and any matches should be in non-execute code paths
```
