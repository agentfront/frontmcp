import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Tool, ToolContext } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import * as idempotencyStore from '../idempotency-store';

jest.mock('../idempotency-store', () => {
  const actual = jest.requireActual('../idempotency-store');
  return { ...actual, openIdempotencyLedger: jest.fn(actual.openIdempotencyLedger) };
});

let charges = 0;

@Tool({ name: 'charge', inputSchema: { amount: z.number() }, idempotent: true })
class ChargeTool extends ToolContext {
  async execute(input: { amount: number }) {
    charges += 1;
    return { charge: charges, amount: input.amount };
  }
}

@Tool({ name: 'checkout', inputSchema: { key: z.string() } })
class CheckoutTool extends ToolContext {
  async execute(input: { key: string }) {
    try {
      const result = await this.callTool('charge', { amount: 5 }, { idempotencyKey: input.key });
      return { inner: result.structuredContent };
    } catch {
      return { failed: true };
    }
  }
}

@App({ id: 'shop', name: 'Shop', tools: [ChargeTool, CheckoutTool] })
class ShopApp {}

const alice = { authContext: { user: { sub: 'alice' }, extra: { sub: 'alice' } } };

describe('the idempotency ledger store', () => {
  let server: DirectMcpServer;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'idempotency-ledger-open', version: '1.0.0' },
      apps: [ShopApp],
      logging: { level: LogLevel.Off },
    });
  });

  afterAll(async () => {
    await server.dispose();
  });

  it('is opened again on the next keyed call after opening it failed', async () => {
    const open = jest.mocked(idempotencyStore.openIdempotencyLedger);
    open.mockRejectedValueOnce(new Error('store unreachable'));

    const failed = await server.callTool('checkout', { key: 'order-1' }, alice);
    const first = await server.callTool('checkout', { key: 'order-1' }, alice);
    const repeat = await server.callTool('checkout', { key: 'order-1' }, alice);

    expect(failed.structuredContent).toEqual({ failed: true });
    expect(first.structuredContent).toEqual({ inner: { charge: 1, amount: 5 } });
    expect(repeat.structuredContent).toEqual({ inner: { charge: 1, amount: 5 } });
    expect(open).toHaveBeenCalledTimes(2);
  });
});
