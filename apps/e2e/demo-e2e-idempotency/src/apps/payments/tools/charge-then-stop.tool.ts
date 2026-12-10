import { Tool, ToolContext, ToolHook, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

/** Where a server started with `STOP_AT` parks the call, as a server that dies there leaves it. */
const stopAt = process.env['STOP_AT'];

const parked = () => new Promise<never>(() => undefined);

@Tool({
  name: 'charge_then_stop',
  description: 'Charges a card, then sends a receipt; a server started with STOP_AT stops in execute() or after it',
  inputSchema: { amount: z.number().positive() },
  idempotent: true,
})
export default class ChargeThenStopTool extends ToolContext {
  async execute(input: { amount: number }) {
    if (stopAt === 'execute') await parked();
    return { ...recordCharge(input.amount, 'USD'), receipt: false };
  }

  @ToolHook.Did('execute')
  async sendReceipt() {
    // A replay sends the answer the call kept, which has its receipt
    if (this.output === undefined) return;
    if (stopAt === 'after-execute') await parked();
    (this.output as { receipt: boolean }).receipt = true;
  }
}
