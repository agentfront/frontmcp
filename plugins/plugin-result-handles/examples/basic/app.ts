import { foldedAnswerSchema, ResultHandlesPlugin } from '@frontmcp/plugin-result-handles';
import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

const orderSchema = z.object({ id: z.number(), status: z.enum(['open', 'shipped']) });

@Tool({
  name: 'export_my_orders',
  description: 'Every order of the person who asks',
  inputSchema: {},
  // The second member lets the answer fold: a client checks it against this schema
  outputSchema: z.union([z.object({ owner: z.string(), orders: z.array(orderSchema) }), foldedAnswerSchema]),
})
export class ExportMyOrders extends ToolContext {
  async execute() {
    const orders = Array.from({ length: 500 }, (_, id) => ({
      id,
      status: id % 2 === 0 ? ('open' as const) : ('shipped' as const),
    }));
    // The caller comes from the request. The handle works for that caller only.
    return { owner: this.auth.user.sub, orders };
  }
}

@App({
  id: 'orders',
  name: 'Orders',
  plugins: [ResultHandlesPlugin.init({ thresholdBytes: 4 * 1024, ttlSeconds: 300, preview: { items: 2 } })],
  tools: [ExportMyOrders],
})
export class OrdersApp {}
