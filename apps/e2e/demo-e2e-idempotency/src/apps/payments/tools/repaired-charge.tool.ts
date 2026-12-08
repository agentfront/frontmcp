import { Tool, ToolContext, ToolHook, z, type FlowCtxOf } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

@Tool({
  name: 'repaired_charge',
  description: 'Charges a card and returns the amount as text, which a hook after execute() repairs into a number',
  inputSchema: { amount: z.number().positive() },
  outputSchema: { chargeId: z.string(), amount: z.number() },
  idempotent: true,
})
export default class RepairedChargeTool extends ToolContext {
  async execute(input: { amount: number }) {
    const { chargeId } = recordCharge(input.amount, 'EUR');
    return { chargeId, amount: `${input.amount}` } as unknown as { chargeId: string; amount: number };
  }

  @ToolHook.Did('execute')
  repairAmount(ctx: FlowCtxOf<'tools:call-tool'>) {
    const output = ctx.state.toolContext?.output as { amount: unknown } | undefined;
    if (output) output.amount = Number(output.amount);
  }
}
