import { Tool, ToolContext, ToolCredentialsRequiredError, ToolHook, z } from '@frontmcp/sdk';

import { recordCharge } from '../charges';

@Tool({
  name: 'connect_after_charge',
  description: 'Charges a card, then a hook after execute() asks the user to connect the CRM',
  inputSchema: { amount: z.number().positive() },
  outputSchema: { chargeId: z.string() },
  idempotent: true,
})
export default class ConnectAfterChargeTool extends ToolContext {
  async execute(input: { amount: number }) {
    return { chargeId: recordCharge(input.amount, 'EUR').chargeId };
  }

  @ToolHook.Did('execute')
  askToConnect() {
    throw new ToolCredentialsRequiredError({
      toolId: 'connect_after_charge',
      providers: ['crm'],
      authUrl: 'https://crm.example.com/connect',
    });
  }
}
