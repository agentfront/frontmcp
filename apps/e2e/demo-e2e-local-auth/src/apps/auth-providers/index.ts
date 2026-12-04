import { App, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'read-github-credential', description: 'Read the GitHub credential of the caller', inputSchema: {} })
class ReadGithubCredentialTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('github');
    return { token: resolved?.credential.type === 'bearer' ? resolved.credential.token : null };
  }
}

@Tool({
  name: 'read-github-credential-scoped',
  description: 'Read the GitHub credential of the caller, asking for scopes and a timeout',
  inputSchema: {},
})
class ReadGithubCredentialScopedTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('github', { scopes: ['repo'], timeout: 5 });
    return { token: resolved?.credential.type === 'bearer' ? resolved.credential.token : null };
  }
}

@App({
  name: 'AuthProviders',
  description: 'Reads a credential of authProvidersVault',
  tools: [ReadGithubCredentialTool, ReadGithubCredentialScopedTool],
})
export class AuthProvidersApp {}
