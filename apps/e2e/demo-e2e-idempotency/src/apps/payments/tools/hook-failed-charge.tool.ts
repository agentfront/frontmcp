import { Tool, ToolContext, ToolHook, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

@Tool({
  name: 'hook_failed_charge',
  description: 'Charges a card, then a hook after execute() fails the call',
  inputSchema: { amount: z.number().positive() },
  outputSchema: { chargeId: z.string() },
  idempotent: true,
})
export default class HookFailedChargeTool extends ToolContext {
  async execute(input: { amount: number }) {
    return { chargeId: recordCharge(input.amount, 'EUR').chargeId };
  }

  @ToolHook.Did('execute')
  failAfterCharge() {
    throw new Error('the receipt service is down');
  }
}
