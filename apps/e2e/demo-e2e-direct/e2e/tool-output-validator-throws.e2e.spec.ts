/**
 * E2E: an output schema whose validator throws is a structuredContent the schema did not accept. Under
 * `validateStructuredContent: 'warn'` the call answers the result as the tool returned it; under `'enforce'` it fails
 * as an invalid output, without the validator's own message.
 */
import { create, Tool, ToolContext, z, type DirectMcpServer } from '@frontmcp/sdk';

const quote = { content: [{ type: 'text' as const, text: '{"price":10}' }], structuredContent: { price: 10 } };
const price = z.number().refine(() => {
  throw new Error('rate service down');
});

@Tool({
  name: 'quote_warn',
  inputSchema: {},
  outputSchema: { price },
  output: { validateStructuredContent: 'warn' },
})
class QuoteWarnTool extends ToolContext {
  async execute() {
    return quote as never;
  }
}

@Tool({
  name: 'quote_enforce',
  inputSchema: {},
  outputSchema: { price },
  output: { validateStructuredContent: 'enforce' },
})
class QuoteEnforceTool extends ToolContext {
  async execute() {
    return quote as never;
  }
}

describe('An output validator that throws E2E', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await create({
      info: { name: 'tool-output-validator-throws', version: '1.0.0' },
      tools: [QuoteWarnTool, QuoteEnforceTool],
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  it("answers the result as returned under 'warn'", async () => {
    const result = await server.callTool('quote_warn', {});

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ price: 10 });
  });

  it("fails as an invalid output under 'enforce'", async () => {
    const result = await server.callTool('quote_enforce', {});

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain('rate service down');
  });
});
