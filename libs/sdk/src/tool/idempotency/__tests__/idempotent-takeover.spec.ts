/**
 * A server that stops while it runs an idempotent call leaves the call's record past its lease: the repeat that takes
 * it over goes on from the output execute() returned, or answers IDEMPOTENCY_OUTCOME_UNKNOWN when execute() had not
 * returned. The tool never runs twice for the key.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Tool, ToolContext } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { type CalledToolError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { ToolHook } from '../../../index';
import { type Scope } from '../../../scope/scope.instance';

let charges = 0;
let starts = 0;
let reportLength = 0;
/** The server "stops" at the next call: it holds there until the test lets it go. */
let stopNext = false;
let reached: () => void = () => undefined;
let letGo: () => void = () => undefined;

/** Parks the call as a stopped server would leave it, and says when it got there. */
function stopHere(): Promise<void> {
  stopNext = false;
  reached();
  return new Promise<void>((resolve) => (letGo = resolve));
}

@Tool({ name: 'charge_then_receipt', inputSchema: { amount: z.number() }, idempotent: true })
class ChargeThenReceiptTool extends ToolContext {
  async execute(input: { amount: number }) {
    charges += 1;
    return { chargeId: `ch_${charges}`, amount: input.amount, receipt: false, report: 'x'.repeat(reportLength) };
  }

  @ToolHook.Did('execute')
  async sendReceipt() {
    // A replay sends the answer the call kept, which has its receipt
    if (this.output === undefined) return;
    if (stopNext) await stopHere();
    (this.output as { receipt: boolean }).receipt = true;
  }
}

@Tool({ name: 'charge_slowly', inputSchema: { amount: z.number() }, idempotent: true })
class ChargeSlowlyTool extends ToolContext {
  async execute(input: { amount: number }) {
    starts += 1;
    if (stopNext) await stopHere();
    charges += 1;
    return { chargeId: `ch_${charges}`, amount: input.amount };
  }
}

@Tool({ name: 'checkout', inputSchema: { key: z.string(), amount: z.number(), target: z.string() } })
class CheckoutTool extends ToolContext {
  async execute(input: { key: string; amount: number; target: string }) {
    try {
      const result = await this.callTool(input.target, { amount: input.amount }, { idempotencyKey: input.key });
      return { inner: result.structuredContent, meta: result._meta ?? null };
    } catch (error) {
      return { failed: (error as CalledToolError).innerCode };
    }
  }
}

@App({ id: 'shop', name: 'Shop', tools: [ChargeThenReceiptTool, ChargeSlowlyTool, CheckoutTool] })
class ShopApp {}

const alice = { authContext: { user: { sub: 'alice' }, extra: { sub: 'alice' } } };

describe('an idempotent call whose server stopped', () => {
  let server: DirectMcpServer;
  let scope: Scope;

  beforeAll(async () => {
    server = await FrontMcpInstance.createDirect({
      info: { name: 'idempotent-takeover', version: '1.0.0' },
      apps: [ShopApp],
      logging: { level: LogLevel.Off },
    });
    scope = (server as unknown as { scope: Scope }).scope;
  });

  afterAll(async () => {
    await server.dispose();
  });

  beforeEach(() => {
    charges = 0;
    starts = 0;
    reportLength = 0;
  });

  /** Start a call that stops where `stopHere()` is, and resolve once it got there. */
  async function startStoppedCall(args: Record<string, unknown>): Promise<{ stopped: Promise<unknown> }> {
    stopNext = true;
    const there = new Promise<void>((resolve) => (reached = resolve));
    const stopped = server.callTool('checkout', args, alice);
    await there;
    return { stopped };
  }

  /** End the lease of every running call, as it ends once the server that renewed it stopped. */
  async function endLeases(): Promise<void> {
    const ledger = await scope.idempotencyLedger();
    const storage = (ledger as unknown as { storage: { keys(p: string): Promise<string[]>; delete(k: string) } })
      .storage;
    for (const key of await storage.keys('*')) if (key.endsWith(':lease')) await storage.delete(key);
  }

  it('goes on from the output execute() returned when it stopped after it, and keeps that answer', async () => {
    const args = { key: 'stop-after-1', amount: 9, target: 'charge_then_receipt' };
    const { stopped } = await startStoppedCall(args);
    await endLeases();

    const taken = await server.callTool('checkout', args, alice);
    const repeat = await server.callTool('checkout', args, alice);

    expect(taken.structuredContent).toMatchObject({ inner: { chargeId: 'ch_1', amount: 9, receipt: true } });
    expect(repeat.structuredContent).toMatchObject({
      inner: { chargeId: 'ch_1', amount: 9, receipt: true },
      meta: { 'frontmcp/idempotency': { replayed: true } },
    });
    expect(charges).toBe(1);
    letGo();
    await stopped;
    expect(charges).toBe(1);
  });

  it('answers IDEMPOTENCY_OUTCOME_UNKNOWN when it stopped before execute() returned, and never runs it again', async () => {
    const args = { key: 'stop-during-1', amount: 3, target: 'charge_slowly' };
    const { stopped } = await startStoppedCall(args);
    await endLeases();

    const taken = await server.callTool('checkout', args, alice);
    const repeat = await server.callTool('checkout', args, alice);

    expect(taken.structuredContent).toEqual({ failed: 'IDEMPOTENCY_OUTCOME_UNKNOWN' });
    expect(repeat.structuredContent).toEqual({ failed: 'IDEMPOTENCY_OUTCOME_UNKNOWN' });
    expect(starts).toBe(1);
    letGo();
    await stopped;
  });

  it('answers IDEMPOTENCY_RESULT_NOT_KEPT when the output execute() returned was too large to keep', async () => {
    reportLength = 2 * 1024 * 1024;
    const args = { key: 'stop-after-2', amount: 5, target: 'charge_then_receipt' };
    const { stopped } = await startStoppedCall(args);
    await endLeases();

    const taken = await server.callTool('checkout', args, alice);
    const repeat = await server.callTool('checkout', args, alice);

    expect(taken.structuredContent).toEqual({ failed: 'IDEMPOTENCY_RESULT_NOT_KEPT' });
    expect(repeat.structuredContent).toEqual({ failed: 'IDEMPOTENCY_RESULT_NOT_KEPT' });
    expect(charges).toBe(1);
    letGo();
    await stopped;
  });

  it('answers a repeat IDEMPOTENCY_KEY_IN_PROGRESS while the server holding the call keeps its lease', async () => {
    const args = { key: 'held-1', amount: 4, target: 'charge_then_receipt' };
    const { stopped: held } = await startStoppedCall(args);

    const repeat = await server.callTool('checkout', args, alice);

    expect(repeat.structuredContent).toEqual({ failed: 'IDEMPOTENCY_KEY_IN_PROGRESS' });
    letGo();
    expect((await held) as { structuredContent: unknown }).toMatchObject({
      structuredContent: { inner: { chargeId: 'ch_1', receipt: true } },
    });
    expect(charges).toBe(1);
  });
});
