import { CachePlugin } from '@frontmcp/plugin-cache';
import { App, Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'get_exchange_rate',
  description: 'The exchange rate between two currencies',
  inputSchema: { from: z.string().length(3), to: z.string().length(3) },
  outputSchema: { rate: z.number(), readAt: z.string() },
  cache: { ttl: 300 }, // repeated calls are answered from the cache for 5 minutes
})
export class GetExchangeRate extends ToolContext {
  async execute({ from, to }: { from: string; to: string }) {
    // Stands in for a slow call to a rates service
    return { rate: from === to ? 1 : 1.1, readAt: new Date().toISOString() };
  }
}

@Tool({
  name: 'get_my_orders',
  description: 'The orders of the person who asks',
  inputSchema: {},
  outputSchema: { owner: z.string(), orders: z.array(z.string()) },
  cache: true, // for the plugin's `defaultTTL`
})
export class GetMyOrders extends ToolContext {
  async execute() {
    // The caller comes from the request, never from an argument
    const owner = this.auth.user.sub;
    return { owner, orders: [`first order of ${owner}`] };
  }
}

/**
 * Each caller has entries of their own, which is the default. `keyByIdentity: false` shares them between all callers:
 * only for an app whose tools answer everyone alike, so not for this one.
 */
@App({
  id: 'shop',
  name: 'Shop',
  plugins: [CachePlugin.init({ type: 'memory', defaultTTL: 60 })],
  tools: [GetExchangeRate, GetMyOrders],
})
export class ShopApp {}
