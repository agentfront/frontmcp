import { Tool, ToolContext, ToolHook, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

@Tool({
  name: 'receipt_after_charge',
  description: 'Charges a card, then a hook after execute() asks whether to send a receipt',
  inputSchema: { amount: z.number().positive() },
  idempotent: true,
})
export default class ReceiptAfterChargeTool extends ToolContext {
  async execute(input: { amount: number }) {
    return { chargeId: recordCharge(input.amount, 'EUR').chargeId, receipt: false };
  }

  @ToolHook.Did('execute')
  async askForReceipt() {
    // A replay sends the answer the call kept, which has its receipt
    if (this.output === undefined) return;
    const answer = await this.elicit('Send a receipt?', z.object({ receipt: z.boolean() }));
    (this.output as { receipt: boolean }).receipt = answer.content?.receipt === true;
  }
}
