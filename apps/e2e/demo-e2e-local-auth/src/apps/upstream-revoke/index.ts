import { AUTH_PROVIDERS_VAULT } from '@frontmcp/auth';
import { z } from '@frontmcp/lazy-zod';
import { App, Tool, ToolContext } from '@frontmcp/sdk';

export const CRM_REFRESH_TOKEN = 'crm-e2e-refresh-placeholder';
export const LEDGER_TOKEN = 'ledger-e2e-strict-placeholder';
export const WIKI_TOKEN = 'wiki-e2e-failing-placeholder';
/** Kept only by the server's credential source, never by the vault. */
export const NOTES_SOURCE_TOKEN = 'notes-e2e-source-placeholder';
/** The `work` connection of `mail`, kept only by the credential source, which lists it. */
export const MAIL_WORK_SOURCE_TOKEN = 'mail-work-e2e-source-placeholder';
/** The credential of `drive` the credential source keeps, until it rotates it while FrontMCP revokes it. */
export const DRIVE_SOURCE_TOKEN = 'drive-e2e-source-placeholder';
/** What the credential source rotates `drive` to. */
export const DRIVE_ROTATED_TOKEN = 'drive-e2e-rotated-placeholder';
/** The refresh token of an expired `billing` credential only a read-only credential source keeps. */
export const BILLING_SOURCE_REFRESH_TOKEN = 'billing-e2e-source-refresh-placeholder';

/** Keeps a credential for each provider, and one for `retired`, a provider no longer registered: only the index finds it. */
@Tool({ name: 'connect-all', description: 'Keeps a credential for every provider', inputSchema: {} })
class ConnectAllTool extends ToolContext {
  async execute() {
    await this.authProviders.set('crm', {
      type: 'oauth',
      accessToken: 'crm-e2e-access-placeholder',
      refreshToken: CRM_REFRESH_TOKEN,
      tokenType: 'Bearer',
      scopes: [],
    });
    await this.authProviders.set('jira', { type: 'bearer', token: 'jira-e2e-placeholder' });
    await this.authProviders.set('ledger', { type: 'bearer', token: LEDGER_TOKEN });
    await this.authProviders.set('wiki', { type: 'bearer', token: WIKI_TOKEN });
    const sub = this.authInfo.user?.sub ?? '';
    await this.get(AUTH_PROVIDERS_VAULT).storeCredential(
      '',
      'retired',
      { type: 'bearer', token: 'retired-e2e' },
      'user',
      sub,
    );
    return 'connected';
  }
}

@Tool({ name: 'revoke-one', description: 'Revokes one credential', inputSchema: { provider: z.string() } })
class RevokeOneTool extends ToolContext {
  async execute({ provider }: { provider: string }) {
    await this.authProviders.revoke(provider);
    return { revoked: provider, stillKept: await this.authProviders.has(provider) };
  }
}

@Tool({ name: 'revoke-all', description: 'Revokes every credential of the caller', inputSchema: {} })
class RevokeAllTool extends ToolContext {
  async execute() {
    return { revoked: (await this.authProviders.revokeAll()).sort() };
  }
}

@Tool({ name: 'delete-me', description: "Deletes the caller's user credentials", inputSchema: {} })
class DeleteMeTool extends ToolContext {
  async execute() {
    const sub = this.authInfo.user?.sub ?? '';
    return { deleted: (await this.get(AUTH_PROVIDERS_VAULT).deleteUser({ sub })).sort() };
  }
}

@Tool({ name: 'kept', description: 'Lists the providers with a kept credential', inputSchema: {} })
class KeptTool extends ToolContext {
  async execute() {
    return { kept: await this.authProviders.listAvailable() };
  }
}

@App({
  name: 'UpstreamRevoke',
  description: 'Revokes credentials upstream with onRevoke, and finds them through the vault index (#1674)',
  tools: [ConnectAllTool, RevokeOneTool, RevokeAllTool, DeleteMeTool, KeptTool],
})
export class UpstreamRevokeApp {}
