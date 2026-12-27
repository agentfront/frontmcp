/** The in-memory elicitation cases, run on Node's AsyncLocalStorage and on the browser async context (#1869). */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Plugin, Tool, ToolContext, type FlowCtxOf, type FrontMcpConfigInput } from '../../common';
import { connect } from '../../direct/connect';
import { ElicitationRequestHook, ElicitationResultHook } from '../../elicitation/hooks/elicitation.hooks';
import { StorageElicitationStore } from '../../elicitation/store/storage-elicitation.store';

const ranStages: string[] = [];
const builtResults: unknown[] = [];

@Plugin({ name: 'elicitation-audit' })
class ElicitationAuditPlugin {
  @ElicitationRequestHook.Did('buildRequestParams')
  async afterRequest() {
    ranStages.push('elicitation:request');
  }

  @ElicitationResultHook.Did('buildResult')
  async afterResult(ctx: FlowCtxOf<'elicitation:result'>) {
    ranStages.push('elicitation:result');
    builtResults.push(ctx.state.elicitResult);
  }
}

@Tool({ name: 'confirm', inputSchema: { ttl: z.number().optional() } })
class ConfirmTool extends ToolContext {
  async execute(input: { ttl?: number }) {
    const answer = await this.elicit('Proceed?', z.object({ confirmed: z.boolean() }), { ttl: input.ttl });
    return { action: answer.status, confirmed: answer.content?.confirmed ?? false };
  }
}

@Tool({ name: 'connect_billing', inputSchema: {} })
class ConnectBillingTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Sign in to billing', z.object({}), {
      mode: 'url',
      url: 'https://billing.example/connect',
    });
    return { action: answer.status, content: answer.content };
  }
}

@Tool({ name: 'connect_billing_with_empty_id', inputSchema: {} })
class ConnectBillingWithEmptyIdTool extends ToolContext {
  async execute() {
    // Straight to the transport, so only the elicitation:request flow sees the empty id
    const answer = await this.context.transport?.elicit('Sign in to billing', z.object({}), {
      mode: 'url',
      url: 'https://billing.example/connect',
      elicitationId: '',
    });
    return { action: answer?.status };
  }
}

@Tool({ name: 'acknowledge', inputSchema: {} })
class AcknowledgeTool extends ToolContext {
  async execute() {
    // A form with no fields, such as a connect link's confirmation code
    const answer = await this.context.transport?.elicit('Your code is K7QM-2XRA', z.object({}), { mode: 'form' });
    return { action: answer?.status ?? 'none' };
  }
}

@Tool({ name: 'pick_color', inputSchema: {} })
class PickColorTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Pick a color', z.object({ color: z.string() }));
    return { action: answer.status, color: answer.content?.color };
  }
}

@Tool({ name: 'pick_count', inputSchema: {} })
class PickCountTool extends ToolContext {
  async execute() {
    const answer = await this.elicit('Pick a count', z.object({ count: z.number() }));
    return { action: answer.status, count: answer.content?.count };
  }
}

@Tool({ name: 'ping', inputSchema: {} })
class PingTool extends ToolContext {
  async execute() {
    return { pong: true };
  }
}

@App({
  id: 'desk',
  name: 'Desk',
  tools: [
    ConfirmTool,
    ConnectBillingTool,
    ConnectBillingWithEmptyIdTool,
    AcknowledgeTool,
    PickColorTool,
    PickCountTool,
    PingTool,
  ],
  plugins: [ElicitationAuditPlugin],
})
class DeskApp {}

function config(): FrontMcpConfigInput {
  return {
    info: { name: 'in-memory-elicitation', version: '1.0.0' },
    apps: [DeskApp],
    logging: { level: LogLevel.Off },
    elicitation: { enabled: true },
  };
}

export function describeInMemoryElicitation(asyncContext: string): void {
  describe(`elicitation through the in-memory transport, on ${asyncContext}`, () => {
    beforeEach(() => {
      ranStages.length = 0;
      builtResults.length = 0;
    });

    it('runs the elicitation:request and elicitation:result flows, so their hooks fire', async () => {
      const client = await connect(config(), {
        onElicitation: async () => ({ action: 'accept', content: { confirmed: true } }),
      });

      const result = (await client.callTool('confirm', {})) as { structuredContent?: unknown };
      await client.close();

      expect(result.structuredContent).toEqual({ action: 'accept', confirmed: true });
      expect(ranStages).toEqual(['elicitation:request', 'elicitation:result']);
    });

    it('takes an accepted answer without content to a form with no fields', async () => {
      const client = await connect(config(), { onElicitation: async () => ({ action: 'accept' }) });

      const result = (await client.callTool('acknowledge', {})) as { isError?: boolean; structuredContent?: unknown };
      await client.close();

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ action: 'accept' });
    });

    it('fails the call when the accepted content does not match the requested schema', async () => {
      const client = await connect(config(), {
        onElicitation: async () => ({ action: 'accept', content: { confirmed: 'yes' } }),
      });

      const result = (await client.callTool('confirm', {})) as { isError?: boolean; structuredContent?: unknown };
      await client.close();

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
    });

    it('takes an accepted URL-mode answer without content, and gives the question an elicitationId', async () => {
      const asked: unknown[] = [];
      const client = await connect(config(), {
        onElicitation: async (request) => {
          asked.push(request);
          return { action: 'accept' };
        },
      });

      const result = (await client.callTool('connect_billing', {})) as { structuredContent?: unknown };
      await client.close();

      expect(result.structuredContent).toEqual({ action: 'accept' });
      expect(asked).toEqual([
        expect.objectContaining({
          mode: 'url',
          url: 'https://billing.example/connect',
          elicitationId: expect.stringMatching(/^elicit-/),
        }),
      ]);
    });

    it('gives a URL-mode question asked with an empty elicitationId a generated one', async () => {
      const asked: unknown[] = [];
      const client = await connect(config(), {
        onElicitation: async (request) => {
          asked.push(request);
          return { action: 'accept' };
        },
      });

      const result = (await client.callTool('connect_billing_with_empty_id', {})) as { structuredContent?: unknown };
      await client.close();

      expect(result.structuredContent).toEqual({ action: 'accept' });
      expect(asked).toEqual([
        expect.objectContaining({ mode: 'url', elicitationId: expect.stringMatching(/^elicit-/) }),
      ]);
    });

    it('gives an accepted URL-mode answer no content, even when the client sends some', async () => {
      const client = await connect(config(), {
        onElicitation: async () => ({ action: 'accept', content: { token: 'from-client' } }),
      });

      const result = (await client.callTool('connect_billing', {})) as { structuredContent?: unknown };
      await client.close();

      expect(result.structuredContent).toStrictEqual({ action: 'accept' });
      expect(builtResults).toStrictEqual([{ status: 'accept' }]);
    });

    it('lets the client call the server before it answers', async () => {
      let client: Awaited<ReturnType<typeof connect>> | undefined;
      const pings: unknown[] = [];
      client = await connect(config(), {
        onElicitation: async () => {
          pings.push(((await client?.callTool('ping', {})) as { structuredContent?: unknown }).structuredContent);
          return { action: 'accept', content: { confirmed: true } };
        },
      });

      const result = (await client.callTool('confirm', {})) as { structuredContent?: unknown };
      await client.close();

      expect(pings).toEqual([{ pong: true }]);
      expect(result.structuredContent).toEqual({ action: 'accept', confirmed: true });
    });

    it('checks each of two open questions on one connection against its own form', async () => {
      const asked: string[] = [];
      let bothAsked!: () => void;
      const whenBothAsked = new Promise<void>((resolve) => (bothAsked = resolve));
      const client = await connect(config(), {
        onElicitation: async (request) => {
          asked.push(request.message);
          if (asked.length === 2) bothAsked();
          await whenBothAsked;
          // The first question is answered while the second one is still open
          if (request.message === 'Pick a count') await new Promise((resolve) => setTimeout(resolve, 20));
          return request.message === 'Pick a color'
            ? { action: 'accept', content: { color: 'red' } }
            : { action: 'accept', content: { count: 3 } };
        },
      });

      const [color, count] = (await Promise.all([
        client.callTool('pick_color', {}),
        client.callTool('pick_count', {}),
      ])) as Array<{
        isError?: boolean;
        structuredContent?: unknown;
      }>;
      await client.close();

      expect(asked.sort()).toEqual(['Pick a color', 'Pick a count']);
      expect(color.isError).toBeFalsy();
      expect(color.structuredContent).toEqual({ action: 'accept', color: 'red' });
      expect(count.isError).toBeFalsy();
      expect(count.structuredContent).toEqual({ action: 'accept', count: 3 });
    });

    it.each([
      ['', async () => undefined],
      [', also when the store cannot delete it', () => Promise.reject(new Error('store is out of reach'))],
      [', also when the store takes long to delete it', () => new Promise<void>(() => undefined)],
    ])('fails an unanswered question with ElicitationTimeoutError%s', async (_store, deletePending) => {
      const stored = jest.spyOn(StorageElicitationStore.prototype, 'setPending');
      const deleted = jest.spyOn(StorageElicitationStore.prototype, 'deletePending').mockImplementation(deletePending);
      const client = await connect(config(), { onElicitation: () => new Promise(() => undefined) });

      const result = (await client.callTool('confirm', { ttl: 50 })) as {
        isError?: boolean;
        content?: Array<{ text?: string }>;
      };
      await client.close();

      expect(result.isError).toBe(true);
      expect(result.content?.[0]?.text).toContain('Elicitation request timed out. The user did not respond');
      const [{ sessionId, elicitId, questionId }] = stored.mock.calls[0];
      expect(questionId).toEqual(expect.any(String));
      expect(deleted.mock.calls).toEqual([[sessionId, elicitId, questionId]]);
      stored.mockRestore();
      deleted.mockRestore();
    });
  });
}
