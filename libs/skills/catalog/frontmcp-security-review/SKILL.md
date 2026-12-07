---
name: frontmcp-security-review
description: "Review a FrontMCP server change for security, and keep its security regression suite passing. Use before merging changes to auth, tokens, sessions, storage (Remember, cache, credentials, tasks), logging, or any tool that reads or writes per-user data; when adding a tool that touches another system on the user's behalf; and when the generated e2e/security suite fails. Covers caller isolation, token checks (expiry, issuer, audience), hidden and internal tools, secrets in logs and errors, untrusted recalled or fetched content, and how to add a regression test for each rule. Triggers: security review, security audit, isolation, cross-user, token validation, secrets in logs, prompt injection, hidden tool, e2e/security."
tags: [security, review, isolation, tokens, secrets, testing, production]
category: production
targets: [all]
bundle: [recommended, full]
priority: 9
visibility: both
license: Apache-2.0
metadata:
  docs: https://frontmcp.dev/reference/deployment/security
---

# FrontMCP Security Review

Every project `frontmcp create` makes has a security regression suite in `e2e/security/`, run by `frontmcp test`. It
starts `e2e/security/security-server.ts` (your app, a probe app and a test identity provider) and checks the rules
below. This skill is the review that goes with it: what to check in a change, and how to turn each rule into a test.

## When to Use This Skill

### Must Use

- A change to `auth`, tokens, sessions, `authorities`, or the server's stores (Redis, SQLite, Remember, cache, vault)
- A new tool, resource or prompt that reads or writes per-user data, or calls another system for the user
- A change to logging, error messages or what a tool returns from an upstream API
- The `e2e/security` suite fails

### Recommended

- Before a release (with `frontmcp-production-readiness`)
- After upgrading `@frontmcp/*` or an auth library

### Skip When

- Pure UI text or documentation changes
- Configuring deployment targets with no auth or storage change (see `frontmcp-deployment`)

> **Decision:** Use this skill for any change that could let one caller see, change or exhaust what belongs to another.

## Rules

| Rule                                                        | What breaks it                                                                                          | Test in `e2e/security/security.e2e.spec.ts`                 |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| One caller never reads another caller's data                | Remember `global` scope for user data, cache with `keyByIdentity: false`, a store key without the user  | two users, write as one, read as the other                  |
| Expired, wrong-issuer and wrong-audience tokens are refused | `expectedAudience` unset, a custom verifier that skips `exp` or `iss`                                   | `createTestToken({ exp: -60 })`, `{ iss }`, `{ aud }` → 401 |
| A hidden tool is refused when called by name                | `visibility: 'internal'` replaced by a description note, an `authorities` check done inside `execute()` | call it by name → `-32602`                                  |
| No secret in logs, errors or results                        | logging `authInfo`, headers or a whole request; `this.fail(error.message)` with an upstream body        | search `server.getLogs()` for the token                     |
| Recalled and fetched content is data                        | putting a recalled value into instructions, or following links it contains                              | assert `untrusted: true` on memory tools                    |
| Writes happen once                                          | a payment or order tool without an idempotency key                                                      | `idempotent: true` and a repeated `idempotencyKey`          |

## Steps

### Step 1: Find what the change touches

List the tools, resources, prompts, plugins and options the diff adds or changes. For each, note: whose data it reads
or writes, where it stores it, what it logs, and what it returns from another system.

### Step 2: Check each rule

- Per-user data uses a per-user scope: `this.remember` with `session` or `user`, the cache plugin with its default
  `keyByIdentity`, credentials through `this.authProviders`.
- Auth: `transparent` or `remote` mode sets `expectedAudience`; nothing bypasses the token check for convenience.
- Hidden means hidden: `visibility: 'internal'`, `authorities` or `availableWhen`, never a check inside `execute()`.
- Errors the model sees are written for it: `this.fail('message')` or `ToolError`, never an upstream error body.
- Tools that write elsewhere take `this.idempotencyKey`, or set `idempotent`.

### Step 3: Add a test for each new rule

Add a probe tool to `e2e/security/probe.app.ts` when the rule needs one, and a test to
`e2e/security/security.e2e.spec.ts`:

```typescript
it("never shows one user another user's invoices", async () => {
  const alice = await suite.connect('alice');
  const bob = await suite.connect('bob');
  await alice.tools.call('create_invoice', { amount: 10 });

  const listed = await bob.tools.call('list_invoices', {});

  expect(listed.json<{ invoices: unknown[] }>().invoices).toEqual([]);
});
```

### Step 4: Keep the suite in step with the server

`e2e/security/security-server.ts` must use the same auth mode, plugins and stores as `src/main.ts`. Point the suite
at another server file with `SECURITY_SERVER_ENTRY`.

## Common Patterns

| Pattern                | Correct                                           | Incorrect                                    | Why                                        |
| ---------------------- | ------------------------------------------------- | -------------------------------------------- | ------------------------------------------ |
| User memory            | `this.remember.set(k, v, { scope: 'user' })`      | `{ scope: 'global' }`                        | global is shared by every caller           |
| Cached per-user answer | `cache: true` (identity in the key)               | `CachePlugin.init({ keyByIdentity: false })` | the first caller's answer is served to all |
| Admin tool             | `visibility: 'internal'` or `authorities`         | `if (!isAdmin) this.fail()` only             | the tool is still listed and reachable     |
| Upstream error         | `this.fail('The invoice service is unavailable')` | `this.fail(response.body)`                   | bodies carry tokens and internal URLs      |

## Verification Checklist

- [ ] `frontmcp test` passes, `e2e/security` included
- [ ] Each new per-user tool has an isolation test
- [ ] No log line or error contains a token, key or password
- [ ] `security-server.ts` matches `src/main.ts` (auth, plugins, stores)

## Troubleshooting

| Problem                                   | Cause                                                      | Solution                                                          |
| ----------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------- |
| Token tests answer 200                    | the server's auth mode is `public`                         | use `transparent` with `expectedAudience` in `security-server.ts` |
| Isolation test reads another user's value | a store keyed without the user                             | use a per-user scope, or put the user in the key                  |
| The suite cannot start the server         | `SECURITY_SERVER_ENTRY` or the import of your app is wrong | fix the path in `security-server.ts`                              |

## Examples

| Example                                           | Description                                                                                                                 |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| The generated `e2e/security/security.e2e.spec.ts` | Caller isolation (memory, cache), token refusals, an internal tool called by name, a bearer token searched for in the logs. |
| Step 3 above                                      | An isolation test for a new per-user tool.                                                                                  |

## Accessing This Skill

| Mode               | How it works                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Filesystem**     | Read `libs/skills/catalog/frontmcp-security-review/` from a clone of the catalog repo, or from a published `@frontmcp/skills` install. SKILL.md is the entry point. |
| **`frontmcp` CLI** | `frontmcp skills read frontmcp-security-review`, `frontmcp skills install frontmcp-security-review`.                                                                |
| **MCP `skill://`** | When a FrontMCP server mounts this skill (`@FrontMcp({ skills: [...] })`), it is served as `skill://frontmcp-security-review/SKILL.md`.                             |

## Reference

- Remember plugin privacy: `frontmcp-development` → `official-plugins.md` (Remember, Privacy)
- Idempotency: `create-tool` → `idempotency.md`
- Production checks: `frontmcp-production-readiness`
