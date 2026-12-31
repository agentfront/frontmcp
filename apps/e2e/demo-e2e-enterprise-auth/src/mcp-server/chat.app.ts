import { deriveAuthorizationId } from '@frontmcp/auth';
import { App, Tool, ToolContext } from '@frontmcp/sdk';

/** Where a server whose people sign in through a provider keeps the provider's tokens, by sign-in. */
interface KeepsProviderTokens {
  orchestratedTokenStore: { deleteTokens(authorizationId: string, providerId: string): Promise<void> };
}

type DeclaresExtensions = { extensions?: object } | undefined;

/** A request on 2026-07-28 says by itself what its client can do. */
interface SaysWhatItsClientCan {
  getMrtrExchange(): { clientCapabilities?: DeclaresExtensions } | undefined;
}

@Tool({ name: 'whoami', description: 'Names the caller of this request', inputSchema: {} })
class WhoamiTool extends ToolContext {
  async execute() {
    return {
      sub: this.auth.user.sub,
      principal: this.auth.principal?.kind ?? null,
      clientId: this.auth.principal?.clientId ?? null,
      scopes: [...this.auth.scopes],
      tenant: this.auth.user.tenantId ?? null,
    };
  }
}

@Tool({ name: 'client-extensions', description: 'Names the extensions the client declares', inputSchema: {} })
class ClientExtensionsTool extends ToolContext {
  async execute() {
    const { sessionId } = this.context;
    const ofRequest = (this.context as unknown as SaysWhatItsClientCan).getMrtrExchange();
    const ofSession = this.scope.notifications.getClientCapabilities(sessionId, this.authInfo) as DeclaresExtensions;
    return { extensions: Object.keys((ofRequest?.clientCapabilities ?? ofSession)?.extensions ?? {}) };
  }
}

@Tool({ name: 'sign-out', description: 'Ends the sign-in of the caller at the provider', inputSchema: {} })
class SignOutTool extends ToolContext {
  async execute() {
    const { orchestratedTokenStore } = this.scope.auth as unknown as KeepsProviderTokens;
    await orchestratedTokenStore.deleteTokens(deriveAuthorizationId(String(this.authInfo.token)), 'workforce');
    return { signedOut: true };
  }
}

@App({ name: 'Chat', description: 'Says who is calling', tools: [WhoamiTool, ClientExtensionsTool, SignOutTool] })
export class ChatApp {}
