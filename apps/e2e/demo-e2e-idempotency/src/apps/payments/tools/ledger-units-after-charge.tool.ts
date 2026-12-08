import { Tool, ToolContext, ToolHook, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

@Tool({
  name: 'ledger_units_after_charge',
  description:
    'Charges a card and returns its ledger units as a bigint, then a hook after execute() asks for a receipt',
  inputSchema: { amount: z.number().positive() },
  idempotent: true,
})
export default class LedgerUnitsAfterChargeTool extends ToolContext {
  async execute(input: { amount: number }) {
    recordCharge(input.amount, 'EUR');
    return { units: BigInt(input.amount) };
  }

  @ToolHook.Did('execute')
  async askForReceipt() {
    await this.elicit('Send a receipt?', z.object({ receipt: z.boolean() }));
  }
}
