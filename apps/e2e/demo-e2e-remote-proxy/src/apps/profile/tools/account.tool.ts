/**
 * Account Tool — asks the provider's account API who the user is, with the upstream token. Never echoes the token.
 */
import { Tool, ToolContext } from '@frontmcp/sdk';

@Tool({
  name: 'account',
  description: "Read the signed-in user's account at the provider",
  inputSchema: {},
})
export class AccountTool extends ToolContext {
  async execute(_input: Record<string, never>) {
    const token = await this.orchestration.getToken('upstream');
    const accountApi = process.env['UPSTREAM_ACCOUNT_API'] ?? 'https://idp.example.com/account';
    const response = await this.fetch(accountApi, { headers: { Authorization: `Bearer ${token}` } });
    return (await response.json()) as { sub: string; signIn: string };
  }
}
