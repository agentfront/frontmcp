import { Tool, ToolContext, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

@Tool({
  name: 'issue_receipt',
  description: 'Issues a receipt, dated when it is issued, once per idempotency key',
  inputSchema: { amount: z.number().positive() },
  outputSchema: { receiptId: z.string(), issuedAt: z.date() },
  idempotent: true,
})
export default class IssueReceiptTool extends ToolContext {
  async execute(input: { amount: number }) {
    return { receiptId: recordCharge(input.amount, 'USD').chargeId, issuedAt: new Date() };
  }
}
