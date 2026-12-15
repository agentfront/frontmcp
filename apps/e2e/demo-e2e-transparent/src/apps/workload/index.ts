import { App, Tool, ToolContext } from '@frontmcp/sdk';

import WhoAmITool from '../tasks/tools/whoami.tool';

/** The key the caller's session-scoped storage is kept under, as the `identity-probe` provider's factory got it. */
@Tool({
  name: 'session-identity',
  description: "Returns the identity the caller's session-scoped credentials are kept under",
  inputSchema: {},
})
class SessionIdentityTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('identity-probe');
    return { identity: resolved?.credential.type === 'bearer' ? resolved.credential.token : null };
  }
}

@App({
  name: 'Workload',
  description: 'Who a workload token from an upstream that redeems Workload Authorization Grants speaks for',
  tools: [WhoAmITool, SessionIdentityTool],
})
export class WorkloadApp {}
