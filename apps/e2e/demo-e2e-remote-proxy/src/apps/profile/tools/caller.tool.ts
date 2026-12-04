/**
 * Caller Tool — what a tool sees of the signed-in caller: its claims, and whether `this.orchestration.getToken()`
 * without a provider id reads remote mode's one provider. Never echoes a token.
 */
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'caller',
  description: 'Report the caller claims and whether the default upstream token is readable',
  inputSchema: {},
})
export class CallerTool extends ToolContext {
  async execute(_input: Record<string, never>) {
    const token = await this.orchestration.tryGetToken();
    return {
      sub: this.auth.user.sub,
      tenant: this.auth.claims['tenant'] ?? null,
      groups: this.auth.claims['groups'] ?? null,
      roles: [...this.auth.roles],
      defaultTokenReceived: token !== null,
    };
  }
}
