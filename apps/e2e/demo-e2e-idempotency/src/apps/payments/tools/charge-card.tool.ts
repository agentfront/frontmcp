import { Tool, ToolContext, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

@Tool({
  name: 'charge_card',
  description: 'Charges a card once per idempotency key',
  inputSchema: { amount: z.number().positive(), currency: z.string().length(3) },
  idempotent: { ttl: 600 },
})
export default class ChargeCardTool extends ToolContext {
  async execute(input: { amount: number; currency: string }) {
    if (input.amount === 13) this.fail('The card was declined');
    return { ...recordCharge(input.amount, input.currency), idempotencyKey: this.idempotencyKey ?? null };
  }
}
