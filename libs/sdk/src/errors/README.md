# FrontMCP Error System

Production-ready error handling for MCP servers with type-safe errors, automatic formatting, and security-conscious error exposure.

## Quick Start

```typescript
import { formatMcpErrorResponse, InvalidInputError, ToolExecutionError, ToolNotFoundError } from '@frontmcp/sdk/errors';

// Throw specific errors in your tools
throw new ToolNotFoundError('my-tool');
throw new InvalidInputError('Missing required field: name');

// Format any error for MCP response
const response = formatMcpErrorResponse(error);
```

## Error Hierarchy

```
McpError (abstract base)
├── CalledToolError (a failed this.callTool(); public when the called tool's error is)
├── PublicMcpError (safe to expose to clients)
│   ├── ToolError (a message for the model; this.fail('message') makes one)
│   ├── ToolNotFoundError
│   ├── ResourceNotFoundError
│   ├── InvalidResourceUriError
│   ├── InvalidInputError
│   ├── InvalidMethodError
│   ├── RateLimitError
│   ├── QuotaExceededError
│   ├── UnauthorizedError
│   ├── SessionMissingError
│   ├── UnsupportedClientVersionError
│   ├── AuthConfigurationError
│   ├── GlobalConfigNotFoundError
│   ├── PromptNotFoundError
│   ├── AuthorizationRequiredError
│   └── Agent errors (AgentNotFoundError, AgentLoopExceededError, etc.)
│
└── InternalMcpError (hidden from clients in production)
    ├── InvalidOutputError
    ├── ToolExecutionError
    ├── ResourceReadError
    ├── PromptExecutionError
    ├── GenericServerError
    ├── DependencyNotFoundError
    ├── InvalidHookFlowError
    ├── InvalidPluginScopeError
    ├── RequestContextNotAvailableError
    └── Agent errors (AgentExecutionError, AgentLlmError, etc.)
```

## Error Categories

### Tool Errors

| Error                | Type     | Code | Description           |
| -------------------- | -------- | ---- | --------------------- |
| `ToolNotFoundError`  | Public   | 404  | Tool does not exist   |
| `ToolExecutionError` | Internal | 500  | Tool execution failed |

### Resource Errors

| Error                     | Type     | Code | Description                                                                 |
| ------------------------- | -------- | ---- | --------------------------------------------------------------------------- |
| `ResourceNotFoundError`   | Public   | 404  | Resource does not exist                                                     |
| `ResourceReadError`       | Internal | 500  | Failed to read resource                                                     |
| `InvalidResourceUriError` | Public   | 400  | Invalid resource URI format (deprecated: nothing throws it; removed in 2.0) |

### Validation Errors

| Error                | Type     | Code | Description              |
| -------------------- | -------- | ---- | ------------------------ |
| `InvalidInputError`  | Public   | 400  | Input validation failed  |
| `InvalidOutputError` | Internal | 500  | Output validation failed |
| `InvalidMethodError` | Public   | 400  | Invalid method called    |

### Auth & Session Errors

| Error                           | Type   | Code | Description                                                      |
| ------------------------------- | ------ | ---- | ---------------------------------------------------------------- |
| `UnauthorizedError`             | Public | 401  | Not authenticated                                                |
| `SessionMissingError`           | Public | 401  | No valid session (deprecated: nothing throws it; removed in 2.0) |
| `UnsupportedClientVersionError` | Public | 400  | Client version not supported                                     |
| `AuthorizationRequiredError`    | Public | 403  | App authorization required (the user must act, see below)        |
| `AuthConfigurationError`        | Public | 500  | Auth misconfiguration                                            |

The errors `@frontmcp/auth` throws (`AuthProvidersNotConfiguredError`, `VaultLoadError` and the rest) reach the client
under their own code, such as `AUTH_PROVIDERS_NOT_CONFIGURED`. Their message is redacted unless the error is public, as
`AuthProvidersNotConfiguredError` is.

### Rate Limiting

| Error                | Type   | Code | Description         |
| -------------------- | ------ | ---- | ------------------- |
| `RateLimitError`     | Public | 429  | Rate limit exceeded |
| `QuotaExceededError` | Public | 429  | Quota exceeded      |

### Prompt Errors

| Error                  | Type     | Code | Description             |
| ---------------------- | -------- | ---- | ----------------------- |
| `PromptNotFoundError`  | Public   | 404  | Prompt does not exist   |
| `PromptExecutionError` | Internal | 500  | Prompt execution failed |

### Agent Errors

| Error                     | Type     | Code | Description                   |
| ------------------------- | -------- | ---- | ----------------------------- |
| `AgentNotFoundError`      | Public   | 404  | Agent does not exist          |
| `AgentLoopExceededError`  | Public   | 400  | Max iterations exceeded       |
| `AgentTimeoutError`       | Public   | 408  | Agent timed out               |
| `AgentVisibilityError`    | Public   | 403  | No visibility to target agent |
| `AgentConfigurationError` | Public   | 500  | Invalid agent configuration   |
| `AgentExecutionError`     | Internal | 500  | Agent execution failed        |
| `AgentLlmError`           | Internal | 500  | LLM adapter failed            |
| `AgentNotConfiguredError` | Internal | 500  | No LLM adapter configured     |
| `AgentToolNotFoundError`  | Internal | 500  | Tool not in agent scope       |

### Configuration Errors

| Error                             | Type     | Code | Description                |
| --------------------------------- | -------- | ---- | -------------------------- |
| `GlobalConfigNotFoundError`       | Public   | 500  | Missing global config      |
| `DependencyNotFoundError`         | Internal | 500  | Missing dependency         |
| `InvalidHookFlowError`            | Internal | 500  | Invalid hook configuration |
| `InvalidPluginScopeError`         | Internal | 500  | Invalid plugin scope       |
| `RequestContextNotAvailableError` | Internal | 500  | No request context         |

## Public vs Internal Errors

### Public Errors (`PublicMcpError`)

- **Safe to expose** to end users
- Message is shown as-is in both development and production
- Use for validation errors, not-found errors, auth errors

```typescript
throw new ToolNotFoundError('my-tool');
// User sees: Tool "my-tool" not found
```

### Internal Errors (`InternalMcpError`)

- **Hidden from users** in production
- Full message shown only in development
- Production shows: "Internal FrontMCP error. Please contact support with error ID: err_xxx"

```typescript
throw new ToolExecutionError('my-tool', dbError);
// Dev: Tool "my-tool" execution failed: Connection refused
// Prod: Internal FrontMCP error. Please contact support with error ID: err_a1b2c3d4
```

## One error contract

`toMcpAnswer(error, { method, protocolVersion, stage })` (`mcp-answer.ts`) is the one function that answers an error,
on every path: `tools/call`, `resources/read`, `prompts/get`, the list and completion handlers, `tasks/*` and the
task runner (which stores exactly what it returns), `skills/*`, `events/*` and the 2026-07-28 dispatcher.

- **The class decides.** `code` is `_meta.code` / `data.code`. The JSON-RPC code is the class's `toJsonRpcError()`
  code, else its `mcpErrorCode`, else its status's (`jsonRpcCodeForStatus`: 401 `-32001`, 403 `-32003`, 413
  `-32600`, 400/404/422 `-32602`, anything else `-32603`). `outcome` is `'result'` (an `isError` result in
  `tools/call`) or `'protocol'` (a JSON-RPC error there too). Every other method answers a JSON-RPC error.
- **Thrown or failed, the same.** `this.fail(error)` answers as `throw error`. A plain `Error` out of an entry's own
  code is `TOOL_EXECUTION_ERROR` / `RESOURCE_READ_ERROR` / `PROMPT_EXECUTION_FAILED` (`entryFailure`); out of a hook
  or framework stage, `SERVER_ERROR`. Every FrontMCP error keeps its own code (`isClientFacingError`).
- **Public by choice.** `this.fail('message')` and `new ToolError(message, { code, data, remedy })` are public. A
  plain `Error`'s message is masked in production on every path; development shows it with `MASKED_ERROR_HINT`.
- **Recognised by brand.** A FrontMCP error carries `Symbol.for('frontmcp.error')` and a string `code`
  (`isFrontMcpError` in `@frontmcp/utils`), so another copy of the SDK's error answers the same.
- **A failed `this.callTool()`** rejects with `CalledToolError` (`CALLED_TOOL_FAILED`, `cause`, `innerCode`,
  `innerTool`), so uncaught it answers as the caller's failure, naming the called tool. The signals the client or
  the user must handle pass through unwrapped (`passesThroughCallTool`, codes in `CALL_TOOL_PASS_THROUGH_CODES`).
- **Logged once**, with the `errorId` the client sees.
- On protocol 2026-07-28 `-32002` is `-32602`; a missing client capability is `-32021` with HTTP 400. Nothing
  else in `-32020..-32099` is emitted.
- **The user must act** (`urlElicitations()`: `ToolCredentialsRequiredError`, `AuthorizationRequiredError`). With
  `context.client` (`answerClientOf` in the handlers: the session's capabilities on 2025, the request's MRTR exchange
  on 2026-07-28), a client that declared URL-mode elicitation is asked to open the page: `-32042` with
  `data.elicitations` on a 2025-era session, an `input_required` result on 2026-07-28 (a retry that already answered
  gets the result below). Otherwise `tools/call` answers an `isError` result whose text names the page for the model
  to pass on, and other methods `-32003`. The task runner passes no client, so a task stores the `isError` result.
  Never `-32001`.

## Error Response Format

An `isError` result's `_meta` and a JSON-RPC error's `data` carry the same fields: `code`, `errorId`, `timestamp`,
`remedy` when set, the class's `publicData()` (an explicit allow-list per class), and `stack` in development only.

```typescript
{
  content: [{ type: 'text', text: 'Error message' }],
  isError: true,
  _meta: {
    code: 'TOOL_ERROR',
    errorId: 'err_a1b2c3d4e5f6g7h8',
    timestamp: '2025-01-04T10:30:00.000Z',
    // ...publicData(), remedy
    stack: '...' // Only in development
  }
}
```

## Error Tracking

Every error has a unique `errorId` for correlation:

```typescript
const error = new ToolExecutionError('my-tool', cause);
console.log(error.errorId); // err_a1b2c3d4e5f6g7h8

// Log with context
logger.error('Tool failed', {
  errorId: error.errorId,
  userId: user.id,
  toolName: 'my-tool',
});
```

## JSON-RPC Error Codes

For MCP protocol compliance, use standard JSON-RPC error codes:

```typescript
import { MCP_ERROR_CODES } from '@frontmcp/sdk/errors';

MCP_ERROR_CODES.RESOURCE_NOT_FOUND; // -32002
MCP_ERROR_CODES.INVALID_REQUEST; // -32600
MCP_ERROR_CODES.METHOD_NOT_FOUND; // -32601
MCP_ERROR_CODES.INVALID_PARAMS; // -32602
MCP_ERROR_CODES.INTERNAL_ERROR; // -32603
MCP_ERROR_CODES.PARSE_ERROR; // -32700
MCP_ERROR_CODES.MISSING_REQUIRED_CLIENT_CAPABILITY; // -32021 (MCP 2026-07-28)
```

## Usage Examples

### In Tools

```typescript
import { Tool, ToolContext } from '@frontmcp/sdk';
import { InvalidInputError } from '@frontmcp/sdk/errors';

@Tool({ name: 'create-user' })
class CreateUserTool {
  async execute(ctx: ToolContext<{ name: string }>) {
    const { name } = ctx.input;

    if (!name || name.length < 2) {
      throw new InvalidInputError('Name must be at least 2 characters');
    }

    return { userId: '123', name };
  }
}
```

### In Resources

```typescript
import { Resource, ResourceContext } from '@frontmcp/sdk';
import { ResourceNotFoundError } from '@frontmcp/sdk/errors';

@Resource({ uri: 'file:///{path}' })
class FileResource {
  async read(ctx: ResourceContext<{ path: string }>) {
    const file = await this.findFile(ctx.params.path);

    if (!file) {
      throw new ResourceNotFoundError(`file:///${ctx.params.path}`);
    }

    return { contents: file.data };
  }
}
```

### In Flows

```typescript
import { Flow, Stage } from '@frontmcp/sdk';
import { ToolExecutionError, ToolNotFoundError } from '@frontmcp/sdk/errors';

class CallToolFlow extends Flow {
  @Stage('findTool')
  async findTool() {
    const tool = this.registry.find(this.state.toolName);
    if (!tool) {
      throw new ToolNotFoundError(this.state.toolName);
    }
    this.state.set('tool', tool);
  }

  @Stage('execute')
  async execute() {
    try {
      return await this.state.tool.execute(this.state.input);
    } catch (error) {
      throw new ToolExecutionError(this.state.toolName, error instanceof Error ? error : undefined);
    }
  }
}
```

### In Handlers

```typescript
import { formatMcpErrorResponse } from '@frontmcp/sdk/errors';

async function handleRequest(request) {
  try {
    return await processRequest(request);
  } catch (error) {
    return formatMcpErrorResponse(error);
  }
}
```

## Creating Custom Errors

```typescript
import { InternalMcpError, PublicMcpError } from '@frontmcp/sdk/errors';

// Public error - shown to users
export class PaymentRequiredError extends PublicMcpError {
  constructor(feature: string) {
    super(`Payment required to access: ${feature}`, 'PAYMENT_REQUIRED', 402);
  }
}

// Internal error - hidden in production
export class ExternalApiError extends InternalMcpError {
  constructor(service: string, cause?: Error) {
    super(`${service} API failed: ${cause?.message}`, 'EXTERNAL_API_ERROR');
  }
}
```

## Error Handler Utility

For centralized error handling with logging:

```typescript
import { createErrorHandler } from '@frontmcp/sdk/errors';

const errorHandler = createErrorHandler({
  isDevelopment: process.env.NODE_ENV !== 'production',
  logger: {
    error: (msg, meta) => console.error(msg, meta),
    warn: (msg, meta) => console.warn(msg, meta),
  },
});

// Use in handlers
const response = errorHandler.handle(error, {
  flowName: 'tools:call-tool',
  toolName: 'my-tool',
});
```

## Environment Configuration

```bash
# Development - includes stack traces
NODE_ENV=development

# Production - safe error messages only
NODE_ENV=production
```

## Best Practices

1. **Use specific error types** - Don't throw generic `Error`
2. **Public vs Internal** - Choose based on what users should see
3. **Include context** - Pass original errors for debugging
4. **Use error IDs** - Log with `errorId` for correlation
5. **Validate early** - Throw `InvalidInputError` before processing
6. **Wrap external errors** - Convert third-party errors to MCP errors

## Files

| File                              | Description                                |
| --------------------------------- | ------------------------------------------ |
| `mcp.error.ts`                    | Base classes and all error definitions     |
| `agent.errors.ts`                 | Agent-specific error classes               |
| `authorization-required.error.ts` | Progressive auth error with elicit support |
| `error-handler.ts`                | Error handler utility class                |
| `index.ts`                        | Barrel exports                             |
