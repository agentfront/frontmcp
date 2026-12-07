import { App, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'read-broken-credential', description: 'Reads a credential whose factory throws', inputSchema: {} })
class ReadBrokenCredentialTool extends ToolContext {
  async execute() {
    return JSON.stringify(await this.authProviders.get('crm'));
  }
}

@Tool({ name: 'read-source-credential', description: 'Reads a credential whose source throws', inputSchema: {} })
class ReadSourceCredentialTool extends ToolContext {
  async execute() {
    return JSON.stringify(await this.authProviders.get('ledger'));
  }
}

@Tool({ name: 'refresh-credential', description: 'Refreshes a credential whose refresh throws', inputSchema: {} })
class RefreshCredentialTool extends ToolContext {
  async execute() {
    await this.authProviders.get('billing');
    return (await this.authProviders.refresh('billing')) === null ? 'refresh failed' : 'refreshed';
  }
}

@App({
  name: 'credential-errors',
  description: 'Tools whose credential factory, refresh or source throws (#1675)',
  tools: [ReadBrokenCredentialTool, ReadSourceCredentialTool, RefreshCredentialTool],
})
export class CredentialErrorsApp {}
