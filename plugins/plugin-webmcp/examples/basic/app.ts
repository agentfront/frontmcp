import { Tool, ToolContext, z } from '@frontmcp/sdk';

@Tool({
  name: 'search_products',
  description: 'Search the products of the shop',
  inputSchema: { query: z.string() },
  outputSchema: { products: z.array(z.string()) },
  annotations: { readOnlyHint: true },
})
export class SearchProducts extends ToolContext {
  async execute({ query }: { query: string }) {
    return { products: ['blue mug', 'red mug'].filter((name) => name.includes(query)) };
  }
}

@Tool({
  name: 'check_out',
  description: 'Order what is in the cart',
  inputSchema: {},
  outputSchema: { orderedBy: z.string() },
  annotations: { destructiveHint: true }, // the browser learns that the call has consequences
})
export class CheckOut extends ToolContext {
  async execute() {
    if (this.auth.isAnonymous) this.fail(new Error('Sign in to check out'));
    return { orderedBy: this.auth.user.sub };
  }
}

@Tool({
  name: 'reset_shop',
  description: 'Reset the demo data of the shop',
  inputSchema: {},
  outputSchema: { reset: z.boolean() },
  availableWhen: { surface: ['mcp'] }, // never offered to the agents of the browser
})
export class ResetShop extends ToolContext {
  async execute() {
    return { reset: true };
  }
}
