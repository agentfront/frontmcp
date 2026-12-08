import { z } from '@frontmcp/lazy-zod';
import { ApprovalPlugin, ApprovalScope, ApprovalStoreToken, type ApprovalStore } from '@frontmcp/plugin-approval';
import { App, Tool, ToolContext } from '@frontmcp/sdk';

/** Pre-approved in the org context the server's gate resolves. */
export const PRE_APPROVED_ORG = { type: 'org', identifier: 'acme' };

const RELEASE_TOOL_ID = 'releases.release';

@Tool({
  name: 'release',
  description: 'Releases a build; pre-approved in the acme org',
  inputSchema: { build: z.string() },
  approval: { required: true, preApprovedContexts: [PRE_APPROVED_ORG] },
})
class ReleaseTool extends ToolContext {
  async execute({ build }: { build: string }) {
    return { released: build };
  }
}

/** Records a denial of `release` in this app's store, for the caller, in the tenant its token names (or session-wide). */
@Tool({
  name: 'deny-release',
  description: "Records a denial of release in the app's store for the calling session",
  inputSchema: { tenant: z.string().optional() },
})
class DenyReleaseTool extends ToolContext {
  async execute({ tenant }: { tenant?: string }) {
    const context = this.tryGetContext();
    const sessionId = context?.verifiedSessionId;
    const store = this.get(ApprovalStoreToken) as ApprovalStore;
    if (!sessionId || !store.denyApproval) this.fail('deny-release needs a verified session and a store that denies');
    await store.denyApproval({
      toolId: RELEASE_TOOL_ID,
      scope: tenant ? ApprovalScope.CONTEXT_SPECIFIC : ApprovalScope.SESSION,
      sessionId,
      ...(tenant && { context: { type: 'tenant', identifier: tenant } }),
      grantedBy: { source: 'admin', identifier: 'security-team' },
    });
    return { denied: tenant ?? 'session' };
  }
}

/** Its own gate, which reads the caller's tenant claim; the server's gate reads the org claim. */
@App({
  id: 'releases',
  name: 'Releases',
  plugins: [
    ApprovalPlugin.init({
      storage: { type: 'memory' },
      contextFrom: ({ user }) =>
        typeof user?.['tenant'] === 'string' ? { type: 'tenant', identifier: user['tenant'] } : undefined,
    }),
  ],
  tools: [ReleaseTool, DenyReleaseTool],
})
export class ReleasesApp {}
