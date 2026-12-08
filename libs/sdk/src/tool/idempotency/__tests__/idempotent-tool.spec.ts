import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Tool, ToolContext, type FrontMcpConfigInput } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { type CalledToolError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';

let charges = 0;
let failNext = false;

@Tool({ name: 'charge', inputSchema: { amount: z.number() }, idempotent: true })
class ChargeTool extends ToolContext {
  async execute(input: { amount: number }) {
    if (failNext) {
      failNext = false;
      this.fail('card declined');
    }
    charges += 1;
    return { charge: charges, amount: input.amount, key: this.idempotencyKey ?? null };
  }
}

@Tool({ name: 'echo_key', inputSchema: {} })
class EchoKeyTool extends ToolContext {
  async execute() {
    return { key: this.idempotencyKey ?? null };
  }
}

@Tool({ name: 'checkout', inputSchema: { key: z.string(), amount: z.number(), target: z.string().optional() } })
class CheckoutTool extends ToolContext {
  async execute(input: { key: string; amount: number; target?: string }) {
    try {
      const result = await this.callTool(input.target ?? 'charge', input.target ? {} : { amount: input.amount }, {
        idempotencyKey: input.key,
      });
      return { inner: result.structuredContent, meta: result._meta ?? null };
    } catch (error) {
      return { failed: (error as CalledToolError).innerCode };
    }
  }
}

@App({ id: 'shop', name: 'Shop', tools: [ChargeTool, EchoKeyTool, CheckoutTool] })
class ShopApp {}

const serverConfig: FrontMcpConfigInput = {
  info: { name: 'idempotent-tool', version: '1.0.0' },
  apps: [ShopApp],
  logging: { level: LogLevel.Off },
};

const alice = { authContext: { user: { sub: 'alice' }, extra: { sub: 'alice' } } };
const bob = { authContext: { user: { sub: 'bob' }, extra: { sub: 'bob' } } };

describe('idempotent tools', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect(serverConfig);
  });

  afterAll(async () => {
    await server.dispose();
  });

  beforeEach(() => {
    charges = 0;
    failNext = false;
  });

  it('runs once for a repeated key and replays the first result', async () => {
    const first = await server.callTool('checkout', { key: 'order-1', amount: 40 }, alice);
    const repeat = await server.callTool('checkout', { key: 'order-1', amount: 40 }, alice);

    expect(first.structuredContent).toMatchObject({ inner: { charge: 1, amount: 40, key: 'order-1' } });
    expect(repeat.structuredContent).toMatchObject({
      inner: { charge: 1, amount: 40, key: 'order-1' },
      meta: { 'frontmcp/idempotency': { replayed: true } },
    });
    expect(charges).toBe(1);
  });

  it('refuses the same key with other arguments with IDEMPOTENCY_KEY_CONFLICT', async () => {
    await server.callTool('checkout', { key: 'order-2', amount: 40 }, alice);
    const conflict = await server.callTool('checkout', { key: 'order-2', amount: 99 }, alice);

    expect(conflict.structuredContent).toEqual({ failed: 'IDEMPOTENCY_KEY_CONFLICT' });
    expect(charges).toBe(1);
  });

  it("keeps one caller's results from another caller with the same key", async () => {
    await server.callTool('checkout', { key: 'order-3', amount: 40 }, alice);
    const other = await server.callTool('checkout', { key: 'order-3', amount: 40 }, bob);

    expect(other.structuredContent).toMatchObject({ inner: { charge: 2 } });
  });

  it('stores no failed result, so the call can be sent again', async () => {
    failNext = true;
    const failed = await server.callTool('checkout', { key: 'order-4', amount: 40 }, alice);
    const retried = await server.callTool('checkout', { key: 'order-4', amount: 40 }, alice);

    expect(failed.structuredContent).toEqual({ failed: 'TOOL_ERROR' });
    expect(retried.structuredContent).toMatchObject({ inner: { charge: 1 } });
  });

  it('gives a tool that is not idempotent the key, and runs it every time', async () => {
    const result = await server.callTool('checkout', { key: 'k-5', amount: 0, target: 'echo_key' }, alice);

    expect(result.structuredContent).toMatchObject({ inner: { key: 'k-5' } });
  });

  it('runs a call without a key every time', async () => {
    await server.callTool('charge', { amount: 1 }, alice);
    await server.callTool('charge', { amount: 1 }, alice);

    expect(charges).toBe(2);
  });
});
