import { Tool, ToolContext, z } from '@frontmcp/sdk';

import type { VaultProvider } from './vault-provider';

/** GitHub: each user connects a fine-grained personal access token, checked against the API before it is kept. */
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
