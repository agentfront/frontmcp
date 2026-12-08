import { App, Tool, ToolContext } from '@frontmcp/sdk';

/** Reads the `consent-check` credential, whose token tells which app a consent to `billing.eu.charge` counts for. */
@Tool({ name: 'refund', description: 'Reads the consent-check credential', inputSchema: {} })
class RefundTool extends ToolContext {
  async execute() {
    const resolved = await this.authProviders.get('consent-check');
    return { token: resolved?.credential.type === 'bearer' ? resolved.credential.token : null };
  }
}

@Tool({ name: 'charge', description: 'A tool of the billing.eu app', inputSchema: {} })
class ChargeTool extends ToolContext {
  async execute() {
    return { charged: true };
  }
}

/** The app `billing`, whose id leads the id of the app `billing.eu`. */
@App({ id: 'billing', name: 'Billing', tools: [RefundTool] })
export class BillingApp {}

@App({ id: 'billing.eu', name: 'Billing EU', tools: [ChargeTool] })
export class BillingEuApp {}
