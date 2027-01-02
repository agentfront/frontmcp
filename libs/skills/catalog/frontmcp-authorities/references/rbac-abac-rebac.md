---
name: rbac-abac-rebac
description: Comparison of RBAC, ABAC, and ReBAC authorization models with when to use each, policy syntax, and examples
---

# RBAC, ABAC, and ReBAC Models

The FrontMCP authorities system supports three authorization models that can be used independently or combined. This reference explains each model, its policy syntax, and when to choose it.

## Model Comparison

| Model     | Based On                                  | Strength                                   | Weakness                                      | Use When                                                |
| --------- | ----------------------------------------- | ------------------------------------------ | --------------------------------------------- | ------------------------------------------------------- |
| **RBAC**  | User roles and permissions                | Simple, well-understood, fast              | No context awareness, role explosion at scale | Fixed role hierarchies (admin, editor, viewer)          |
| **ABAC**  | Attributes of user, resource, environment | Flexible, context-aware, fine-grained      | More complex to configure and debug           | Tenant isolation, environment gates, dynamic conditions |
| **ReBAC** | Relationships between users and resources | Models ownership and hierarchies naturally | Requires external relationship store          | Document ownership, team membership, org hierarchies    |

## RBAC -- Role-Based Access Control

RBAC checks whether the user has specific roles or permissions. Roles and permissions are extracted from JWT claims via `claimsMapping`. A caller without the claim has none, which `not: { roles: { any: [...] } }` admits; a claim that is neither a list of strings nor a string denies every rule on it, under `not` too (see [Claims Mapping](./claims-mapping.md#how-claims-mapping-works)).

### Roles Policy

```typescript
interface RbacRolesPolicy {
  /** User must have ALL of these roles (AND) */
  all?: string[];
  /** User must have at least ONE of these roles (OR) */
  any?: string[];
}
```

When both `all` and `any` are set, both conditions must be satisfied.

**Examples:**

```typescript
// User must be an admin
authorities: {
  roles: { any: ['admin', 'superadmin'] },
}

// User must have BOTH 'reviewer' AND 'approver' roles
authorities: {
  roles: { all: ['reviewer', 'approver'] },
}

// User must have 'editor' AND at least one of 'us-team' or 'eu-team'
authorities: {
  roles: {
    all: ['editor'],
    any: ['us-team', 'eu-team'],
  },
}
```

### Permissions Policy

Same structure as roles, but checked against the user's permissions array.

```typescript
interface RbacPermissionsPolicy {
  all?: string[];
  any?: string[];
}
```

**Examples:**

```typescript
// User must have the 'users:delete' permission
authorities: {
  permissions: { all: ['users:delete'] },
}

// User must have 'content:read' AND ('content:write' OR 'content:publish')
authorities: {
  permissions: {
    all: ['content:read'],
    any: ['content:write', 'content:publish'],
  },
}
```

### Combining Roles and Permissions

Within a single policy object, roles and permissions are combined using the `operator` field (default `'AND'`).

```typescript
// User must be an admin AND have 'users:delete' permission
authorities: {
  roles: { any: ['admin'] },
  permissions: { all: ['users:delete'] },
}

// User must be an admin OR have 'users:delete' permission
authorities: {
  roles: { any: ['admin'] },
  permissions: { all: ['users:delete'] },
  operator: 'OR',
}
```

## ABAC -- Attribute-Based Access Control

ABAC evaluates conditions against a context envelope containing `user`, `claims`, `input`, and `env`. This enables tenant isolation, environment-specific gates, and dynamic value matching.

### Context Envelope

The evaluation context has four top-level namespaces:

| Prefix     | Content                                                                                                             | Example Path                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `user.*`   | Resolved user info (`sub`, `subject`, `principalIssuer`, `roles`, `permissions`, `claims`, `tenantId`, `principal`) | `user.sub`, `user.roles`, `user.principal` |
| `claims.*` | Raw JWT claims                                                                                                      | `claims.org_id`, `claims.email`            |
| `input.*`  | Tool, agent and event subscription arguments, as the input schema parses them, and a resource template's parameters | `input.tenantId`, `input.projectId`        |
| `env.*`    | Runtime environment variables                                                                                       | `env.NODE_ENV`, `env.REGION`               |

### Users of Another Issuer

A subject names a person only within the issuer that named it. For a user of the server's own issuer, `user.sub` is the subject. For a user another issuer named (one of `providerConfig.additionalIssuers`, any with `verifyIssuer: false`, a provider that signs users in in local mode, or the identity provider of an ID-JAG), it is `issuer-principal:<encoded issuer>:<subject>` (since 2.0, BC2-240), so a rule or a relationship for `1042` is about the server's own user alone:

```typescript
import { qualifiedSubject } from '@frontmcp/auth';

const partnerUser = qualifiedSubject('1042', { issuer: 'https://partner.example.com' });
// 'issuer-principal:https%3A%2F%2Fpartner.example.com:1042'

authorities: {
  attributes: {
    conditions: [{ path: 'user.sub', op: 'in', value: ['1042', partnerUser] }];
  }
}
```

A rule that leaves a user out (`neq`, `notIn`, `not`) leaves out the user it names, and a caller without a `user.sub` (see Missing values). Name that user of every issuer the server accepts, or compare `user.subject` to leave the subject out whoever named it:

```typescript
{ path: 'user.sub', op: 'notIn', value: ['1042', partnerUser] }
{ path: 'user.subject', op: 'neq', value: '1042' }
```

`user.subject` is the subject alone, and `user.principalIssuer` the other issuer (`undefined` for the server's own users, and `''` for a token without an `iss`, which `verifyIssuer: false` accepts: `issuer-principal::1042`). `claims.*` and `{ fromClaims }` read the token as it is, so a rule on `claims.sub` needs one on `claims.iss` beside it when the server accepts several issuers. The same holds for a server-level tool that apps with sign-ins of their own share under `splitByApp`: `user.sub` is the subject at each app.

A subject does not say its tenant either. An identity provider with several tenants may give one subject to a person in each, and `user.sub` and `user.subject` are then the same for both: name `user.tenantId` in the rule, the relationship or `audience.tenantId` of an event beside it.

The tenant works the same way: `user.tenantId` is a tenant another issuer named only when `auth.issuerTenants` lists it for that issuer (BC2-241; the server log names one that is not listed), while a claim such as `claims.org_id` is what the token says, whoever issued it. A rule that leaves a tenant out (`neq`, `notIn`, `not`) refuses a caller whose tenant is not listed, as it refuses one whose token names no tenant. A rule that asks for none (`exists: false`) admits both: put a condition beside it that asks for the server's own users:

```typescript
{ path: 'user.tenantId', op: 'exists', value: false }
{ path: 'user.principalIssuer', op: 'exists', value: false }
```

### Simple Match

The `match` field provides simple equality checks. All pairs must match (AND semantics).

```typescript
authorities: {
  attributes: {
    match: {
      'claims.org_id': 'tenant-abc',
      'env.NODE_ENV': 'production',
    },
  },
}
```

`user.principal` is `'person'`, `'machine'` (a client acting for itself, such as a client-credentials token) or `'anonymous'`, as the request's auth decided it on every transport, `'anonymous'` when the auth options' `principal` resolver fails (see `frontmcp-config` → `configure-auth-modes`, Person or machine). A tool for people only:

```typescript
authorities: { attributes: { match: { 'user.principal': 'person' } } }
// a machine's token: attributes.match: 'user.principal' expected 'person' but got 'machine'
```

Detection alone does not mark every machine: a service account whose `sub` differs from its client id (a Keycloak service account, say) reads as a `'person'`, so `match: { 'user.principal': 'person' }` admits it. A people-only rule needs the auth options' `principal` resolver, or provider claims that mark every machine token (`gty`, `idtyp: 'app'`, or a `sub` equal to its client id).

### Advanced Conditions

The `conditions` array supports operators. All conditions must pass (AND semantics).

```typescript
interface AbacCondition {
  path: string; // Dot-path into context envelope
  op: AbacOperator; // Comparison operator
  value: unknown; // Literal or DynamicValueRef
}
```

**Available operators:**

| Operator     | Description                       | Example                                                                     |
| ------------ | --------------------------------- | --------------------------------------------------------------------------- |
| `eq`         | Strict equality                   | `{ path: 'claims.tier', op: 'eq', value: 'enterprise' }`                    |
| `neq`        | Not equal                         | `{ path: 'claims.status', op: 'neq', value: 'suspended' }`                  |
| `in`         | Value is in array                 | `{ path: 'env.REGION', op: 'in', value: ['us-east', 'eu-west'] }`           |
| `notIn`      | Value is not in array             | `{ path: 'claims.role', op: 'notIn', value: ['blocked'] }`                  |
| `gt`         | Greater than (number)             | `{ path: 'claims.tokenVersion', op: 'gt', value: 2 }`                       |
| `gte`        | Greater than or equal             | `{ path: 'claims.apiQuota', op: 'gte', value: 100 }`                        |
| `lt`         | Less than (number)                | `{ path: 'claims.failCount', op: 'lt', value: 5 }`                          |
| `lte`        | Less than or equal                | `{ path: 'claims.riskScore', op: 'lte', value: 50 }`                        |
| `contains`   | String contains or array includes | `{ path: 'claims.email', op: 'contains', value: '@corp.com' }`              |
| `startsWith` | String starts with                | `{ path: 'user.sub', op: 'startsWith', value: 'service-' }`                 |
| `endsWith`   | String ends with                  | `{ path: 'claims.email', op: 'endsWith', value: '@acme.com' }`              |
| `exists`     | Has a value, or (`false`) none    | `{ path: 'user.sub', op: 'exists', value: true }`                           |
| `empty`      | No value, or (`false`) one        | `{ path: 'claims.status', op: 'empty', value: true }`                       |
| `matches`    | Regex match                       | `{ path: 'claims.email', op: 'matches', value: '^.*@(acme\|corp)\\.com$' }` |

An anonymous caller (public mode, `allowAnonymous`, or an `anon:` session) has no `user.sub`, even when `claimsMapping.userId` points at another claim, and a subject that is not a string counts as anonymous too, so `{ path: 'user.sub', op: 'exists', value: true }` admits signed-in callers only. A caller whose identity carries no `sub` at all gets the string `claimsMapping.userId` resolves to as its `user.sub`, when there is one, and so passes `exists`. When `claimsMapping.userId` resolves to something other than a string, a signed-in caller keeps its own `sub`. A denied `tools/call` returns an error result with `_meta.code: 'AUTHORITY_DENIED'`. On a production server (`NODE_ENV=production`) the refusal names the entry only (`Access denied to Tool "<name>"`) and carries no policy, expected or actual values: `_meta` / `data` hold the code and, when `scopeMapping` names scopes that grant the entry, `requiredScopes`. Outside production it carries the whole denial (`deniedBy`, `denial`); the server log always says why.

Every condition needs a `value` the operator can use: `exists` and `empty` take `true` or `false`, `in`/`notIn` a non-empty list, `gt`/`gte`/`lt`/`lte` a number, and `startsWith`/`endsWith`/`matches` a string; a `{ fromInput }` / `{ fromClaims }` reference works for all but `exists` and `empty`, and `matches` takes `{ fromClaims }` only: its pattern never comes from the caller's arguments, and a rule that reads it from there fails startup. A condition without one (for example `{ path: 'user.sub', op: 'exists' }`, which would admit every caller without a `sub`) fails startup with `Invalid authorities rule`, and the engine denies it.

A `matches` pattern runs only when it is at most 256 characters, a valid regular expression, and free of nested or overlapping repetition (such as `(a+)+`). A literal pattern that breaks one of these rules fails startup with `Invalid authorities rule`; one taken from `fromClaims` makes the check deny as unresolved, under `not` too. A value longer than 10,000 characters, or one the pattern can take too long to match, is not matched either: that check also denies as unresolved.

### Rules on an email

The `email` of a token may be one that the user typed on the sign-in page, or one a provider has not verified. The token
says `email_verified: false` beside it then, and no rule decides by it: a condition on `claims.email` is undecided, so the
rule denies, under `not` too, and a guard, a custom evaluator or a relationship resolver finds no `email` in the claims. A
token that says nothing of `email_verified`, as from a provider whose tokens the server takes directly, keeps its address.
A rule can ask for a verified one:

```typescript
authorities: {
  attributes: {
    conditions: [
      { path: 'claims.email', op: 'endsWith', value: '@acme.com' },
      { path: 'claims.email_verified', op: 'eq', value: true },
    ],
  },
}
```

This denies a token without `email_verified` as well. Local sign-in with `auth.authenticate` has `true` there when the
verifier returns `email` and `email_verified: true` among its `claims`. `claimsMapping` and `auth.tenant` take no address
with the mark either: with `claimsMapping.userId: 'email'`, `user.sub` is the token's own `sub` then. A `claimsResolver`
that returns the address is taken at its word.

For a provider that checks addresses and never sends `email_verified`, set `verifiesEmail: true` on its entry in
`auth.providers` or `auth.assertionGrants.issuers`, or in `providerConfig` in remote mode. You state by it that the
provider checks them: its tokens have no mark then, unless it sends an `email_verified` other than `true`.

### Types an operator compares

A comparison never converts a value: a numeric text is a text, so `gt` doesn't compare `'5'` with `3`. Where the token or the arguments give a number as text, let the entry's `inputSchema` or the identity provider make it a number, or compare it as text (`value: '5'`). An environment variable (`env.*`) is always a text.

| Operator                 | The value of `path`                  | The `value` of the condition                           |
| ------------------------ | ------------------------------------ | ------------------------------------------------------ |
| `eq`, `neq`, `match`     | a string, a finite number, a boolean | one of the same type, or `null` (no value equals it)   |
| `in`, `notIn`            | a string, a finite number, a boolean | a list of these with an item of the same type          |
| `gt`, `gte`, `lt`, `lte` | a finite number                      | a finite number                                        |
| `contains`               | a string, or a list                  | a string; for a list, a value of the type of its items |
| `startsWith`, `endsWith` | a string                             | a string                                               |
| `matches`                | a string                             | a string that is a usable pattern                      |
| `exists`, `empty`        | any                                  | `true` or `false`                                      |

A pair of other types can't be checked, and the condition denies as one with a missing value does, under `not` too: `claims.level neq 5` refuses a token with `level: '5'`, and `claims.role notIn ['blocked']` one whose `role` is a list (write `not` around `contains` for a list). A list with items of several types is compared with the items of the value's type; it doesn't decide on a value it holds in another type (`'1'` for `[1, 'admin']`), nor say that a value is not in it when it holds an object or a list.

A guard, a custom evaluator and a relationship resolver decide with `true` and `false` (a guard also with a message). `undefined` or `null` is no answer, and denies under `not` too. None of the three is called for a caller whose roles or permissions can't be read as a list of names (`ctx.user.unreadable` names the list, see [claims-mapping](claims-mapping.md)): a rule that needs one is undecided then and denies, under `not` too, as a rule on `roles` or `permissions` does.

### Missing values

A condition compares two values: the one `path` reads (`input.*`, `claims.*`, `user.*`, `env.*`) and `value`, or what a `{ fromInput }` / `{ fromClaims }` reference in it resolves to. A value that is absent, `null`, an empty string or an empty list is missing, on either side. A condition with a missing value can't be checked, so it never satisfies `match` or any operator, `neq` and `notIn` included, and doesn't grant under `not` either: `not` around it denies, and an `allOf`/`anyOf` that depends on it denies. A ReBAC check denies the same way for a `resourceId` reference without a value and for a caller without a `user.sub`. A `null` or an empty string written in the rule itself is a value: `{ path: 'claims.org', op: 'neq', value: '' }` admits every caller with an `org`.

Two operators ask about that. `empty: true` (since 2.0) holds for every way a value is missing, absent, `null`, an empty string and an empty list, and `empty: false` for a value that is there. `exists: true` holds for a value that is there, `exists: false` for one that is absent or `null`; an empty string or list is neither, so `exists` denies on it with both. Neither decides on a claim whose path goes through a value that is no object: with `org: 'acme'` in the token, `claims.org.status` is not missing but unreadable, and every condition on it denies, under `not` too. An argument has the shapes its schema allows, so there both decide: with `filter: 'sales'`, `input.filter.team` is missing. A rule that is to admit a caller or a call without the value says so. The three most common ones:

```typescript
// Everyone but suspended accounts, and also a token that has no `status`
authorities: {
  anyOf: [
    { attributes: { conditions: [{ path: 'claims.status', op: 'empty', value: true }] } },
    { attributes: { conditions: [{ path: 'claims.status', op: 'neq', value: 'suspended' }] } },
  ],
}

// Only a token whose claim has no value, instead of `match: { 'claims.deleted_at': null }` or `eq` with `''`, which
// have nothing to compare and deny everyone. It holds for a token without the claim too, as every way of having none does
authorities: { attributes: { conditions: [{ path: 'claims.deleted_at', op: 'empty', value: true }] } }

// Everything but one group, and also a caller in no group (`groups: []`) or without the claim
authorities: {
  anyOf: [
    { attributes: { conditions: [{ path: 'claims.groups', op: 'empty', value: true }] } },
    { not: { attributes: { conditions: [{ path: 'claims.groups', op: 'contains', value: 'suspended' }] } } },
  ],
}
```

A rule on `roles` or `permissions` needs none of this: they are lists a caller may have none of (`not: { roles: { any: ['suspended'] } }`, with `claimsMapping.roles` naming the claim).

A rule with `exists: true` denies on a claim that is there and empty. The server names such a rule only when it also looks into the list with `contains`, so read the others by hand: where the claim can be an empty text or list, say what that gets with `empty`.

The server logs one warning at startup for each rule that denies where a value is missing and doesn't say so, `The authorities of Tool "close_case" deny where a value is missing: attributes.conditions[0] ('claims.status' neq) ... (BC2-510)`: a rule with `neq`, `notIn` or `not`, or one that compares with `null` or `''`, on a claim, a variable that is not set, or an argument a call can leave out (one with a default of `''` or `[]` too). Where a caller without the claim is to be refused, put `{ path, op: 'empty', value: false }` beside the condition: the rule then says it, and the warning ends.

For an argument, make it required instead (in the `inputSchema`, with a prompt's `required`, or as a path parameter; with `.min(1)` where it can be empty): a call without it is refused, the entry stays listed, and the warning ends. A list has no arguments, so a condition that asks for one to be there (`empty: false` or `exists: true` on `input.*`, as `eq` does) leaves the entry out of `tools/list` and of CodeCall's lists, though a call with the argument still runs.

A call that leaves a required argument out is refused by a rule that compares it, with `AUTHORITY_DENIED`, before its input validation.

### Dynamic Value References

Instead of hardcoding values, reference runtime data from tool input or JWT claims.

```typescript
// Match tenant from tool input
{ path: 'claims.org_id', op: 'eq', value: { fromInput: 'tenantId' } }

// Match a value from another claim
{ path: 'claims.department', op: 'eq', value: { fromClaims: 'manager.department' } }
```

`input.*` paths and `{ fromInput }` values read the arguments as the entry's input schema parses them, with its defaults, coercions and transforms applied (since 1.14; before, the arguments as sent): a rule `input.tier neq 'restricted'` refuses a call that leaves `tier` out when the schema defaults it to `'restricted'`, and `input.project notIn ['payroll']` refuses `' Payroll '` when the schema trims and lowercases it. Arguments the schema refuses are checked as sent, and the call then fails its input validation. A field left out, `null`, an empty string and an empty list count as missing (see Missing values).

> **`fromInput` is for tools, agents, prompts, events and resource templates.** **Tools**,
> **agents**, **prompts** (the arguments of `prompts/get`) and **events** (the
> arguments of `events/subscribe`, `events/poll` and `events/stream`) pass
> request input into the authorities evaluation, and a **`@ResourceTemplate`**
> passes its URI's parameters on `resources/read` and `resources/subscribe`: the
> value its `paramsSchema` gives, so a parameter the schema makes a number is
> compared with a number (`value: 7`, not `'7'`), and the strings of the URI
> without one. A `@Resource` with a fixed `uri` has no such input, so a
> `fromInput` reference (in an ABAC condition or a ReBAC `resourceId`) has nothing
> to resolve against there — gate it with role / permission / `fromClaims`
> policies instead. (Separately, list-time discovery filtering, `tools/list`,
> `prompts/list` and `events/list` alike, runs without any input at all, so
> entries with `fromInput` policies are also left out of list results for
> everyone — reserve them for call-time and subscribe-time enforcement. A
> condition whose `path` reads `input.*` is compared without a value there:
> `neq` keeps the entry in the list, `eq` leaves it out.)

### ABAC Examples

**Tenant isolation:**

```typescript
@Tool({
  name: 'get_tenant_data',
  inputSchema: { tenantId: z.string() },
  authorities: {
    attributes: {
      conditions: [
        { path: 'claims.org_id', op: 'eq', value: { fromInput: 'tenantId' } },
      ],
    },
  },
})
export default class GetTenantDataTool extends ToolContext { ... }
```

**Environment gate:**

```typescript
@Tool({
  name: 'run_migration',
  authorities: {
    attributes: {
      conditions: [
        { path: 'env.NODE_ENV', op: 'in', value: ['staging', 'production'] },
        { path: 'claims.role', op: 'eq', value: 'dba' },
      ],
    },
  },
})
export default class RunMigrationTool extends ToolContext { ... }
```

**Authenticated user check:**

```typescript
authorities: {
  attributes: {
    conditions: [{ path: 'user.sub', op: 'exists', value: true }],
  },
}
```

## ReBAC -- Relationship-Based Access Control

ReBAC checks whether the authenticated user has a specific relationship to a named resource. This requires a `RelationshipResolver` that queries your authorization backend (SpiceDB, OpenFGA, custom database).

### Policy Syntax

```typescript
interface RebacPolicy {
  /** Relationship type (e.g., 'owner', 'member', 'viewer') */
  type: string;
  /** Resource type (e.g., 'document', 'site', 'org') */
  resource: string;
  /** Resource identifier -- literal, from input, or from claims */
  resourceId: ResourceIdRef;
}

type ResourceIdRef = string | { fromInput: string } | { fromClaims: string };
```

### Implementing a Relationship Resolver

The resolver is passed via the `authorities.relationshipResolver` config in `@FrontMcp()`. It must implement the `RelationshipResolver` interface. A server whose rules or profiles check `relationships` without a `relationshipResolver` fails startup with `Relationship resolver required`, since those checks could never pass.

```typescript
import type { RelationshipResolver, AuthoritiesEvaluationContext } from '@frontmcp/auth';

const myRelationshipResolver: RelationshipResolver = {
  async check(
    type: string,
    resource: string,
    resourceId: string,
    userSub: string,
    ctx: AuthoritiesEvaluationContext,
  ): Promise<boolean> {
    // userSub is ctx.user.sub: the subject, with its issuer for a user of another issuer
    // Example: query SpiceDB / OpenFGA / your database
    const result = await spiceDb.checkPermission({
      subject: { object: { objectType: 'user', objectId: userSub } },
      permission: type,
      resource: { objectType: resource, objectId: resourceId },
    });
    return result.permissionship === 'HAS_PERMISSION';
  },
};

// In @FrontMcp({ authorities: { ... } })
authorities: {
  claimsMapping: { roles: 'roles' },
  relationshipResolver: myRelationshipResolver,
  profiles: { ... },
}
```

### ReBAC Examples

**Document ownership:**

```typescript
@Tool({
  name: 'edit_document',
  inputSchema: { documentId: z.string() },
  authorities: {
    relationships: {
      type: 'owner',
      resource: 'document',
      resourceId: { fromInput: 'documentId' },
    },
  },
})
export default class EditDocumentTool extends ToolContext { ... }
```

**Team membership:**

```typescript
@Tool({
  name: 'view_team_dashboard',
  inputSchema: { teamId: z.string() },
  authorities: {
    relationships: {
      type: 'member',
      resource: 'team',
      resourceId: { fromInput: 'teamId' },
    },
  },
})
export default class ViewTeamDashboardTool extends ToolContext { ... }
```

**Multiple relationships (AND):**

```typescript
@Tool({
  name: 'approve_expense',
  inputSchema: { expenseId: z.string(), departmentId: z.string() },
  authorities: {
    relationships: [
      { type: 'manager', resource: 'department', resourceId: { fromInput: 'departmentId' } },
      { type: 'reviewer', resource: 'expense', resourceId: { fromInput: 'expenseId' } },
    ],
  },
})
export default class ApproveExpenseTool extends ToolContext { ... }
```

## Combining Models

The real power of the authorities system is combining models in a single policy. All fields within a policy are combined using `operator` (default `'AND'`).

**RBAC + ABAC (role AND tenant match):**

```typescript
authorities: {
  roles: { any: ['admin'] },
  attributes: {
    conditions: [
      { path: 'claims.org_id', op: 'eq', value: { fromInput: 'tenantId' } },
    ],
  },
}
```

**RBAC + ReBAC (role AND document ownership):**

```typescript
authorities: {
  roles: { any: ['editor'] },
  relationships: {
    type: 'owner',
    resource: 'document',
    resourceId: { fromInput: 'documentId' },
  },
}
```

**Complex: admin bypasses ownership, others need ownership:**

```typescript
authorities: {
  anyOf: [
    { roles: { any: ['admin'] } },
    {
      roles: { any: ['editor'] },
      relationships: {
        type: 'owner',
        resource: 'document',
        resourceId: { fromInput: 'documentId' },
      },
    },
  ],
}
```

## Decision Guide

Use this guide to pick the right model for your use case:

| Question                                  | If Yes                                 | If No                  |
| ----------------------------------------- | -------------------------------------- | ---------------------- |
| Are roles/permissions defined in the IdP? | Start with RBAC                        | Consider ABAC or ReBAC |
| Do you need tenant isolation?             | Use ABAC with `{ fromInput: ... }`     | RBAC may suffice       |
| Do you need per-resource ownership?       | Use ReBAC with a relationship resolver | RBAC or ABAC           |
| Do you need environment-specific gates?   | Use ABAC with `env.*` paths            | Not needed             |
| Is the logic too complex for one model?   | Combine with `allOf`/`anyOf`           | Keep it simple         |

## Reference

- Types: `libs/auth/src/authorities/authorities.types.ts`
- Evaluators: `libs/auth/src/authorities/authorities.evaluator.ts`
- Context: `libs/auth/src/authorities/authorities.context.ts`
- Related: `references/claims-mapping.md`, `references/authority-profiles.md`, `references/custom-evaluators.md`
