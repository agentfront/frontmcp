import { App, Tool, ToolContext } from '@frontmcp/sdk';

const NOTES_KEY = 'notes-e2e-set-placeholder';
const NOTES_ROTATED_KEY = 'notes-e2e-rotated-placeholder';

/** Reads `crm` (a factory), refreshes it, reads `ledger` (the source) and `broken` (a factory that throws). */
@Tool({ name: 'use-credentials', description: 'Uses one credential of each kind', inputSchema: {} })
class UseCredentialsTool extends ToolContext {
  async execute() {
    await this.authProviders.get('crm');
    await this.authProviders.refresh('crm');
    await this.authProviders.get('ledger');
    await this.authProviders.get('broken').catch(() => undefined);
    return 'used';
  }
}

/** Sets, rotates and revokes the caller's `notes` credential. */
@Tool({ name: 'change-notes-credential', description: 'Sets, rotates and revokes a credential', inputSchema: {} })
class ChangeNotesCredentialTool extends ToolContext {
  async execute() {
    await this.authProviders.set('notes', { type: 'api_key', key: NOTES_KEY, headerName: 'X-Api-Key' });
    await this.authProviders.rotate('notes', { type: 'api_key', key: NOTES_ROTATED_KEY, headerName: 'X-Api-Key' });
    await this.authProviders.revoke('notes');
    return 'changed';
  }
}

@App({
  name: 'CredentialAudit',
  description: 'Uses and changes credentials, for the credential.audit log (#1672)',
  tools: [UseCredentialsTool, ChangeNotesCredentialTool],
})
export class CredentialAuditApp {}
