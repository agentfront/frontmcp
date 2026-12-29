import 'reflect-metadata';

import { App, event, FrontMcp, Tool, ToolContext, z } from '@frontmcp/sdk';

const OrderCreated = event({ name: 'order.created', payloadSchema: { orderId: z.string() } });

/** Read from outside: one order was shipped since the subscription was made. */
const OrderShipped = event({
  name: 'order.shipped',
  payloadSchema: { orderId: z.string() },
  async check(_args, cursor) {
    const events = cursor === 'subscribed' ? [{ data: { orderId: 'o-shipped' } }] : [];
    return { events, cursor: cursor === null ? 'subscribed' : 'read' };
  },
});

@Tool({
  name: 'place_order',
  description: 'Publishes order.created; without `wait`, it answers before the publish is done',
  inputSchema: { orderId: z.string(), wait: z.boolean() },
})
class PlaceOrderTool extends ToolContext {
  async execute({ orderId, wait }: { orderId: string; wait: boolean }) {
    const publishing = this.events.publish(OrderCreated, { orderId });
    return { matched: wait ? (await publishing).matched : null };
  }
}

@App({ id: 'cf-events-app', name: 'cf-events-app', tools: [PlaceOrderTool], events: [OrderCreated, OrderShipped] })
class CfEventsApp {}

@FrontMcp({
  info: { name: 'cf-events-fixture', version: '1.0.0' },
  apps: [CfEventsApp],
  http: { entryPath: '/mcp' },
  tasks: { enabled: false },
  events: {
    store: { type: process.env['EVENTS_STORE'] === 'd1' ? 'cloudflare-d1' : 'cloudflare-durable-object' },
    subscriptions: { maxPerPrincipal: 2, allowNoExpiry: true },
    webhook: { delivery: { backoffMs: 100 } },
  },
  auth: {
    mode: 'transparent',
    provider: 'https://idp.example.com',
    providerConfig: { jwks: JSON.parse(process.env['PROVIDER_JWKS'] ?? '{"keys":[]}') },
    requireAudience: false,
    tenant: 'org_id',
  },
})
class CfEventsServer {}

export default CfEventsServer;
