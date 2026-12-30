import { z } from '@frontmcp/lazy-zod';
import { Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  message: z.string().default('hello'),
};

type Input = z.infer<z.ZodObject<typeof inputSchema>>;

@Tool({
  name: 'ip-rate-limited',
  description: 'An echo tool limited per client IP (2 requests per minute)',
  inputSchema,
  rateLimit: {
    maxRequests: 2,
    windowMs: 60_000,
    partitionBy: 'ip',
  },
})
export default class IpRateLimitedTool extends ToolContext {
  async execute(input: Input) {
    return { echo: input.message };
  }
}
