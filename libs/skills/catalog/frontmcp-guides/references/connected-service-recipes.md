---
name: connected-service-recipes
description: Tested recipes for tools that act on a user's GitHub, Slack, Notion, Google Workspace and Salesforce through authProviders, and the integrations gallery.
---

# Connected-service recipes

Each recipe is one `authProvidersVault` provider and one tool that calls the service with
`this.fetch(url, { credentials: { provider } })`. The tested source is
`apps/e2e/demo-e2e-recipes/src/recipes/` in the FrontMCP repo: its e2e test starts all five in one server and checks
that each tool is gated until the user connects the service.

Two ways to get the user's credential:

- **Token the user connects** (GitHub, Slack, Notion): `connect` gives a user without a credential a link to a page
  where they paste a token; `verify` checks it against the service before it is kept, encrypted, per user.
- **OAuth through a connection platform** (Google Workspace, Salesforce): their access tokens expire within hours, so a
  platform (Nango, Paragon, or your own token store) runs the OAuth flow and refreshes them, and
  `authProvidersVault.source` reads the current token.

Every provider lists `origins`: the credential is sent only there (required in 2.0).

## Server

```typescript
@FrontMcp({
  info: { name: 'workspace-assistant', version: '1.0.0' },
  apps: [RecipesApp],
  auth: { mode: 'transparent', provider: 'https://your-idp.example.com', expectedAudience: 'https://mcp.example.com' },
  authProvidersVault: {
    providers: [githubProvider, slackProvider, notionProvider, googleProvider, salesforceProvider],
    source: connectionSource, // Google Workspace and Salesforce
  },
  elicitation: { enabled: true }, // the client shows the code the connect pages ask for in transparent mode
})
export default class Server {}
```

Set `VAULT_SECRET` (the same on every instance) and `FRONTMCP_PUBLIC_URL` (the connect links name it).

## GitHub

```typescript
export const githubProvider: VaultProvider = {
  name: 'github',
  scope: 'user',
  loading: 'lazy',
  origins: ['https://api.github.com'],
  factory: async () => null,
  connect: {
    label: 'GitHub fine-grained personal access token',
    verify: async ({ value }) => {
      const response = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${value}` } });
      return response.ok
        ? { ok: true, credential: { type: 'bearer', token: value } }
        : { ok: false, message: 'GitHub refused that token.' };
    },
  },
};

@Tool({
  name: 'github_list_issues',
  description: 'List open issues of a repository',
  inputSchema: { owner: z.string(), repo: z.string() },
  authProviders: ['github'],
  annotations: { readOnlyHint: true, openWorldHint: true },
})
export class GithubListIssuesTool extends ToolContext {
  async execute({ owner, repo }: { owner: string; repo: string }) {
    const response = await this.fetch(`https://api.github.com/repos/${owner}/${repo}/issues?state=open`, {
      credentials: { provider: 'github' },
      headers: { accept: 'application/vnd.github+json' },
    });
    if (!response.ok) this.fail(`GitHub answered ${response.status} for ${owner}/${repo}`);
    const issues = (await response.json()) as Array<{ number: number; title: string }>;
    return { issues: issues.map(({ number, title }) => ({ number, title })) };
  }
}
```

## Slack

Same shape as GitHub: `origins: ['https://slack.com']`, `verify` calls `https://slack.com/api/auth.test` and checks
`ok`, and `slack_post_message` posts to `chat.postMessage`. The tool sets `idempotent: true`, so a client that sends
the same `frontmcp/idempotency-key` again does not post twice.

## Notion

`origins: ['https://api.notion.com']`; the user connects an internal integration secret shared with the pages it may
read. Every request sends `Notion-Version: 2022-06-28`; `verify` calls `/v1/users/me`, and `notion_search` posts to
`/v1/search`.

## Google Workspace

```typescript
export const googleProvider: VaultProvider = {
  name: 'google',
  scope: 'user',
  loading: 'lazy',
  origins: ['https://www.googleapis.com'],
  factory: async () => null,
};

export const connectionSource: CredentialSource = {
  get: async ({ provider, user }) => {
    const token = user ? await connectionTokenOf(provider, user.sub) : undefined; // your platform's client
    return token ? { type: 'bearer', token } : null;
  },
};
```

`google_calendar_upcoming` lists `authProviders: [{ name: 'google', scopes: ['https://www.googleapis.com/auth/calendar.readonly'] }]`
(the scope is advertised in the protected resource metadata) and reads `calendar/v3/calendars/primary/events`.

## Salesforce

`origins: ['https://*.my.salesforce.com']` (the org's My Domain), the same `source`, and `salesforce_find_accounts` runs
a SOQL query against `<instance>/services/data/v62.0/query`.

## What the user sees before connecting

A call without the credential is refused before `execute()` with `TOOL_CREDENTIALS_REQUIRED`: a URL-mode elicitation
for clients that take one, else an `isError` result whose text gives the connect link (token recipes) or names the
provider (connection-platform recipes). In transparent mode the connect page asks for a confirmation code, which the
client shows with the URL-mode elicitation, or in a form before the model gets the link; a client that shows neither
gets no link. See `create-tool` → `auth-providers.md`.

## Integrations gallery

| Service             | Recipe                     | Credential                    | Tested in          |
| ------------------- | -------------------------- | ----------------------------- | ------------------ |
| GitHub              | `github_list_issues`       | fine-grained token, `connect` | `demo-e2e-recipes` |
| Slack               | `slack_post_message`       | bot or user token, `connect`  | `demo-e2e-recipes` |
| Notion              | `notion_search`            | integration secret, `connect` | `demo-e2e-recipes` |
| Google Workspace    | `google_calendar_upcoming` | OAuth, `source`               | `demo-e2e-recipes` |
| Salesforce          | `salesforce_find_accounts` | OAuth, `source`               | `demo-e2e-recipes` |
| Any OpenAPI service | generated tools            | `authProviders` per operation | `demo-e2e-openapi` |

For signing users in to the server itself, see `frontmcp-config` → `identity-provider-presets.md`.

## Community showcase

Projects built with FrontMCP are listed on the frontmcp.dev showcase page. To add yours, open a pull request on the
frontmcp.dev repository that adds one entry (name, one-line description, link, and the FrontMCP features it uses), or
open an issue on agentfront/frontmcp with the `showcase` label.
