import { Tool, ToolContext, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

@Tool({
  name: 'receipt_card',
  description: 'Charges once per idempotency key and shows the receipt as a card',
  inputSchema: { amount: z.number().positive() },
  outputSchema: { chargeId: z.string(), amount: z.number() },
  idempotent: true,
  ui: {
    template: (ctx: { output: { amount?: number } }) => `<b id="receipt-amount">${ctx.output.amount}</b>`,
    escapeStringResults: false,
  },
})
export default class ReceiptCardTool extends ToolContext {
  async execute(input: { amount: number }) {
    return { chargeId: recordCharge(input.amount, 'USD').chargeId, amount: input.amount };
  }
}
