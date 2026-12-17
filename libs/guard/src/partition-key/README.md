# partition-key

Partition key resolution for request bucketing in rate limiting and concurrency control.

## Strategies

A partition key determines how requests are grouped into buckets. Built-in strategies:

| Strategy    | Key Source                                         | Fallback                                   |
| ----------- | -------------------------------------------------- | ------------------------------------------ |
| `'global'`  | Returns the literal string `'global'`              | --                                         |
| `'ip'`      | `context.clientIp`                                 | `'unknown-ip'`                             |
| `'session'` | `context.sessionId`                                | -- (always present)                        |
| `'userId'`  | `context.userId` (with `context.tenant`, when set) | `context.sessionId`                        |
| `'tenant'`  | `context.tenant`                                   | `'no-tenant'`                              |
| `'caller'`  | `user:` + `context.userId` (with `context.tenant`) | `context.clientIp`, then `'ip:unresolved'` |

If `partitionBy` is `undefined`, it defaults to `'global'`.

`context.userId` is the user's `sub`, or `issuer-principal:<issuer>:<sub>` for a user of another issuer than the server's own.

## Custom Functions

You can pass a function `(ctx: PartitionKeyContext) => string` for arbitrary bucketing, such as one bucket per client IP
within each tenant:

```typescript
const partitionBy = (ctx: PartitionKeyContext) => `${ctx.tenant ?? 'no-tenant'}:${ctx.clientIp ?? 'unknown-ip'}`;
```

Read the tenant from `context.tenant` rather than from `context.userId`: treat `userId` as an opaque id.

## Exports

- `resolvePartitionKey(partitionBy, context)` -- resolves a partition key string from a strategy and context
- `buildStorageKey(entityName, partitionKey, suffix?)` -- builds a colon-separated storage key (e.g., `my-tool:user-42:rl`)
- `PartitionKeyStrategy` -- union type of built-in strategy strings
- `CustomPartitionKeyFn` -- custom resolver function type
- `PartitionKeyContext` -- context interface (`sessionId`, `clientIp?`, `userId?`)
- `PartitionKey` -- union of `PartitionKeyStrategy | CustomPartitionKeyFn`

## Usage

```typescript
import { buildStorageKey, resolvePartitionKey } from '@frontmcp/guard';

const pk = resolvePartitionKey('session', { sessionId: 'sess-42' });
// 'sess-42'

const storageKey = buildStorageKey('my-tool', pk, 'rl');
// 'my-tool:sess-42:rl'
```
