import { ApprovalPlugin, userGrantor } from '@frontmcp/plugin-approval';
import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'delete_ticket',
  description: 'Delete a support ticket for good. Needs approval: call approve_delete first.',
  inputSchema: { id: z.string() },
  outputSchema: { id: z.string(), deleted: z.boolean() },
  approval: { approvalMessage: 'delete_ticket needs the user to approve it. Call approve_delete first.' },
})
export class DeleteTicket extends ToolContext {
  async execute({ id }: { id: string }) {
    return { id, deleted: true };
  }
}

@Tool({
  name: 'approve_delete',
  description: 'Ask the user to allow delete_ticket for this session',
  inputSchema: {},
  outputSchema: { approved: z.boolean() },
})
export class ApproveDelete extends ToolContext {
  async execute() {
    // The user answers this form in the client. The model can't, so it never approves its own calls.
    const answer = await this.elicit('Allow the assistant to delete tickets?', z.object({ allow: z.boolean() }));
    if (answer.status !== 'accept' || !answer.content?.allow) return { approved: false };

    // Kept for the caller of this request, in this session
    await this.approval.grantSessionApproval('help-desk.delete_ticket', { grantedBy: userGrantor(this.auth.user.sub) });
    return { approved: true };
  }
}

@App({
  id: 'help-desk',
  name: 'Help Desk',
  plugins: [ApprovalPlugin.init()],
  tools: [DeleteTicket, ApproveDelete],
})
export class HelpDeskApp {}
