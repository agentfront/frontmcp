/** A run looks its entry up again when the hooks change meanwhile, so that both are of one version of a package. */
import 'reflect-metadata';

import { EntryUpdatingError } from '../../errors';
import HookRegistry from '../../hooks/hook.registry';
import { App, FrontMcpInstance, LogLevel, Tool, ToolContext } from '../../index';
import CallToolFlow from '../../tool/flows/call-tool.flow';

const executed = jest.fn();

@Tool({ name: 'pay', inputSchema: {} })
class PayTool extends ToolContext {
  async execute() {
    executed();
    return 'paid';
  }
}

@App({ id: 'billing', name: 'Billing', tools: [PayTool] })
class BillingApp {}

describe('a call whose hooks change while its tool is looked up', () => {
  const lookups = jest.spyOn(CallToolFlow, 'resolveHookOwnerId');

  /** What a call answers when the hooks are other ones after each of so many lookups. */
  async function answerAfter(changes: number): Promise<unknown> {
    const server = await FrontMcpInstance.createDirect({
      info: { name: 'entry-lookups', version: '1.0.0' },
      apps: [BillingApp],
      logging: { level: LogLevel.Off },
    });
    lookups.mockClear();
    executed.mockClear();
    const { calls } = lookups.mock;
    const revision = jest
      .spyOn(HookRegistry.prototype, 'revision', 'get')
      .mockImplementation(() => Math.min(calls.length, changes));
    try {
      return await server.callTool('pay', {}).catch((error: unknown) => error);
    } finally {
      revision.mockRestore();
      await server.dispose();
    }
  }

  it.each([0, 1, 9])('looks it up once more for each of %i changes', async (changes) => {
    expect(JSON.stringify(await answerAfter(changes))).toContain('paid');
    expect(lookups).toHaveBeenCalledTimes(changes + 1);
    expect(executed).toHaveBeenCalledTimes(1);
  });

  it('is refused after 10 lookups, without a run of the tool', async () => {
    const answer = await answerAfter(Infinity);

    expect(answer).toEqual(
      expect.objectContaining({
        isError: true,
        _meta: expect.objectContaining({ code: 'ENTRY_UPDATING', retryable: true }),
      }),
    );
    expect(lookups).toHaveBeenCalledTimes(10);
    expect(executed).not.toHaveBeenCalled();
    expect(new EntryUpdatingError().statusCode).toBe(503);
  });
});
