import { Tool, ToolContext, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

@Tool({
  name: 'misreported_charge',
  description: 'Charges a card, then returns a result its output schema refuses',
  inputSchema: { amount: z.number().positive() },
  outputSchema: { chargeId: z.number() },
  idempotent: true,
})
export default class MisreportedChargeTool extends ToolContext {
  async execute(input: { amount: number }) {
    return { chargeId: recordCharge(input.amount, 'EUR').chargeId } as unknown as { chargeId: number };
  }
}
