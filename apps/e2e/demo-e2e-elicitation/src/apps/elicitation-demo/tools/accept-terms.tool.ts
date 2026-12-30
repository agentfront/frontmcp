import { z } from '@frontmcp/lazy-zod';
import { PublicMcpError, Tool, ToolContext } from '@frontmcp/sdk';

const inputSchema = {
  closed: z.boolean().default(false).describe('Whether the sign-up is closed'),
};

const outputSchema = z.object({
  accepted: z.boolean(),
});

type Input = z.infer<z.ZodObject<typeof inputSchema>>;
type Output = z.infer<typeof outputSchema>;

@Tool({
  name: 'accept-terms',
  description: 'Asks the user to accept a message, with a form that has no fields.',
  inputSchema,
  outputSchema,
})
export default class AcceptTermsTool extends ToolContext {
  async execute(input: Input): Promise<Output> {
    const result = await this.elicit('Do you accept the terms?', z.object({}));
    if (input.closed) throw new PublicMcpError('The sign-up is closed', 'SIGN_UP_CLOSED', 409);
    return { accepted: result.status === 'accept' };
  }
}
