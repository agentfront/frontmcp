import { describeToolInputSchema } from '../tools/describe.schema';
import { executeToolDescription, executeToolInputSchema } from '../tools/execute.schema';
import { invokeToolInputSchema } from '../tools/invoke.schema';

/** A namespaced tool's name in 1.x form (`users:list`), which 2.0 lists as `users.list`. */
const COLON_TOOL_NAME = /['"][\w-]+:[\w-]+['"]/;

describe('CodeCall tool descriptions', () => {
  it('call tools by their dotted names in the execute example', () => {
    expect(executeToolDescription).toContain("callTool('users.list'");
    expect(executeToolDescription).toContain("callTool('orders.list'");
    expect(executeToolDescription).not.toMatch(COLON_TOOL_NAME);
  });

  it.each([
    ['execute allowedTools', executeToolInputSchema.allowedTools.description],
    ['describe toolNames', describeToolInputSchema.toolNames.description],
    ['invoke tool', invokeToolInputSchema.tool.description],
  ])('give dotted tool names as examples in %s', (_label, description) => {
    expect(description).toContain('billing.getInvoice');
    expect(description).not.toMatch(COLON_TOOL_NAME);
  });
});
