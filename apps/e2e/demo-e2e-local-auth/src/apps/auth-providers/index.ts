import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

const CALLER_FIELDS = ['sessionId', 'userSub', 'userKey', 'userEmail', 'userName', 'appId', 'toolId'];

/** The caller fields each provider's factory or refresh got on its latest call (e2e/local-auth-global-providers). */
export const callerFieldsSeen: Record<string, string[]> = {};

/** How many times the GitHub credential was revoked upstream (`onRevoke`, with GITHUB_ON_REVOKE=1). */
export const upstreamRevocations = { github: 0 };

export function recordCallerFields(provider: string, context: object): void {
  callerFieldsSeen[provider] = CALLER_FIELDS.filter(
    (field) => (context as Record<string, unknown>)[field] !== undefined,
  );
}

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

@Tool({
  name: 'read-provider',
  description: 'Read a provider credential, and the caller fields its factory got',
  inputSchema: { provider: z.string() },
})
class ReadProviderTool extends ToolContext {
  async execute({ provider }: { provider: string }) {
    const resolved = await this.authProviders.get(provider);
    const token = resolved?.credential.type === 'bearer' ? resolved.credential.token : null;
    return { token, callerFields: callerFieldsSeen[provider] ?? null };
  }
}

@Tool({
  name: 'refresh-provider',
  description: 'Refresh a provider credential, answering the refusal code when it is refused',
  inputSchema: { provider: z.string() },
})
class RefreshProviderTool extends ToolContext {
  async execute({ provider }: { provider: string }) {
    try {
      const resolved = await this.authProviders.refresh(provider);
      return { token: resolved?.credential.type === 'bearer' ? resolved.credential.token : null };
    } catch (error) {
      return { refused: (error as { code?: string }).code ?? String(error) };
    }
  }
}

@Tool({
  name: 'revoke-github',
  description: 'Revoke the GitHub credential of the caller, answering the refusal code when it fails',
  inputSchema: {},
})
class RevokeGithubTool extends ToolContext {
  async execute() {
    try {
      await this.authProviders.revoke('github');
      return { revoked: true, upstreamRevocations: upstreamRevocations.github };
    } catch (error) {
      return { refused: (error as { code?: string }).code ?? String(error) };
    }
  }
}

@App({
  name: 'AuthProviders',
  description: 'Reads a credential of authProvidersVault',
  tools: [
    ReadGithubCredentialTool,
    ReadGithubCredentialScopedTool,
    ReadProviderTool,
    RefreshProviderTool,
    RevokeGithubTool,
  ],
})
export class AuthProvidersApp {}
