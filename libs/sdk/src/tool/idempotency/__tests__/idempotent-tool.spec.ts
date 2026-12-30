import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import { App, LogLevel, Plugin, Tool, ToolContext, type FlowCtxOf, type FrontMcpConfigInput } from '../../../common';
import { type DirectMcpServer } from '../../../direct/direct.types';
import { type CalledToolError } from '../../../errors';
import { FrontMcpInstance } from '../../../front-mcp/front-mcp';
import { ToolHook } from '../../../index';
import { IdempotencyLedger } from '../idempotency-ledger';

let charges = 0;
let failNext = false;
let stamps = 0;
let quotes = 0;
let quoteBroken = false;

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

@Tool({ name: 'stamp', inputSchema: {}, outputSchema: { at: z.date(), count: z.number() }, idempotent: true })
class StampTool extends ToolContext {
  async execute() {
    stamps += 1;
    return { at: new Date(Date.UTC(2026, 0, stamps)), count: stamps };
  }
}

@Tool({ name: 'quote', inputSchema: {}, outputSchema: { price: z.number() }, idempotent: true })
class QuoteTool extends ToolContext {
  async execute() {
    quotes += 1;
    return { price: quoteBroken ? `${quotes}` : quotes } as { price: number };
  }
}

let stampChecks = 0;

/** An output schema that stamps each value it checks with the count of its checks so far. */
const stampingOutput = {
  '~standard': {
    version: 1 as const,
    vendor: 'test',
    validate: (value: unknown) => ({ value: { ...(value as object), stamp: ++stampChecks } }),
  },
};

@Tool({
  name: 'stamped',
  inputSchema: {},
  outputSchema: stampingOutput,
  outputJsonSchema: { type: 'object', properties: { stamp: { type: 'number' } } },
  idempotent: true,
})
class StampedTool extends ToolContext {
  async execute() {
    return {};
  }
}

let onceChecks = 0;

/** An output schema that accepts the first value it checks only. */
const checkedOnceOutput = {
  '~standard': {
    version: 1 as const,
    vendor: 'test',
    validate: (value: unknown) =>
      ++onceChecks === 1 ? { value } : { issues: [{ message: 'checked more than once' }] },
  },
};

@Tool({
  name: 'checked_once',
  inputSchema: {},
  outputSchema: checkedOnceOutput,
  outputJsonSchema: { type: 'object' },
  idempotent: true,
})
class CheckedOnceTool extends ToolContext {
  async execute() {
    return { ok: true };
  }
}

let edits = 0;

@Tool({ name: 'edited', inputSchema: {}, outputSchema: { n: z.number() }, idempotent: true })
class EditedTool extends ToolContext {
  async execute() {
    edits += 1;
    return { n: 1 };
  }
}

@Tool({ name: 'repaired', inputSchema: {}, outputSchema: { n: z.number() }, idempotent: true })
class RepairedTool extends ToolContext {
  async execute() {
    edits += 1;
    return { n: 'three' } as unknown as { n: number };
  }
}

let hookFails = true;

@Tool({ name: 'hook_failed', inputSchema: {}, outputSchema: { n: z.number() }, idempotent: true })
class HookFailedTool extends ToolContext {
  async execute() {
    edits += 1;
    return { n: edits };
  }
}

@Tool({ name: 'stage_failed', inputSchema: {}, outputSchema: { n: z.number() }, idempotent: true })
class StageFailedTool extends ToolContext {
  async execute() {
    edits += 1;
    return { n: edits };
  }
}

/**
 * Edits the output of `edited` and `repaired` in place, as a hook after execute() may, fails `hook_failed` after
 * execute(), and fails `stage_failed` in a finalize-group stage before `finalize`.
 */
@Plugin({ name: 'output-editor' })
class OutputEditorPlugin {
  @ToolHook.Did('execute')
  edit(ctx: FlowCtxOf<'tools:call-tool'>) {
    const name = ctx.state.tool?.metadata.name;
    const output = ctx.state.toolContext?.output as { n: unknown } | undefined;
    if (!output) return;
    if (name === 'edited') output.n = 2;
    if (name === 'repaired') output.n = 3;
    if (name === 'hook_failed' && hookFails) throw new Error('hook failed');
  }

  @ToolHook.Will('releaseSemaphore')
  failStage(ctx: FlowCtxOf<'tools:call-tool'>) {
    if (ctx.state.tool?.metadata.name === 'stage_failed') throw new Error('stage failed');
  }
}

let bigChecks = 0;

/** An output schema that turns a bigint into a number, and accepts the first value it checks only. */
const bigintOnceOutput = {
  '~standard': {
    version: 1 as const,
    vendor: 'test',
    validate: (value: unknown) =>
      ++bigChecks === 1
        ? { value: { n: Number((value as { n: bigint }).n) } }
        : { issues: [{ message: 'checked more than once' }] },
  },
};

@Tool({
  name: 'big',
  inputSchema: {},
  outputSchema: bigintOnceOutput,
  outputJsonSchema: { type: 'object', properties: { n: { type: 'number' } } },
  idempotent: true,
})
class BigTool extends ToolContext {
  async execute() {
    return { n: 7n };
  }
}

@Tool({
  name: 'receipt_card',
  inputSchema: {},
  outputSchema: { total: z.number() },
  idempotent: true,
  ui: {
    template: (ctx: { output: { total?: number } }) => `<b id="total">${ctx.output.total}</b>`,
    escapeStringResults: false,
  },
})
class ReceiptCardTool extends ToolContext {
  async execute() {
    charges += 1;
    return { total: 5 };
  }
}

@Tool({
  name: 'receipt_note',
  inputSchema: {},
  outputSchema: { total: z.number() },
  idempotent: true,
  ui: { template: (ctx) => ctx.helpers.html`<b id="total">${(ctx.output as { total: number }).total}</b>` },
})
class ReceiptNoteTool extends ToolContext {
  async execute() {
    charges += 1;
    return { content: [{ type: 'text' as const, text: 'You paid 5.' }], structuredContent: { total: 5 } };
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
      return { inner: result.structuredContent, meta: result._meta ?? null, parts: result.content };
    } catch (error) {
      return { failed: (error as CalledToolError).innerCode };
    }
  }
}

let askedCharges = 0;

@Tool({ name: 'ask_charge', inputSchema: { amount: z.number() }, idempotent: true })
class AskChargeTool extends ToolContext {
  async execute(input: { amount: number }) {
    const answer = await this.elicit('Charge the card?', z.object({ go: z.boolean() }));
    askedCharges += 1;
    return { go: answer.content?.go === true, amount: input.amount, charge: askedCharges };
  }
}

/** Calls `ask_charge` with a key, as a dispatcher does, and reports the elicitation it asked, its answer or its error. */
@Tool({ name: 'dispatch_ask', inputSchema: { key: z.string(), amount: z.number() } })
class DispatchAskTool extends ToolContext {
  async execute({ key, amount }: { key: string; amount: number }) {
    const ctx = Object.defineProperty({ authInfo: this.authInfo }, 'idempotencyKey', { value: key });
    try {
      const asked = await this.scope.runFlow('tools:call-tool', {
        request: { method: 'tools/call', params: { name: 'ask_charge', arguments: { amount } } },
        ctx,
      });
      const meta = asked?._meta as { elicitationPending?: { elicitId: string } } | undefined;
      return { elicitId: meta?.elicitationPending?.elicitId ?? null, answer: asked?.structuredContent ?? null };
    } catch (error) {
      return { failed: (error as { code?: string }).code ?? null };
    }
  }
}

@App({
  id: 'shop',
  name: 'Shop',
  plugins: [OutputEditorPlugin],
  tools: [
    ChargeTool,
    StampTool,
    QuoteTool,
    StampedTool,
    CheckedOnceTool,
    EditedTool,
    RepairedTool,
    HookFailedTool,
    StageFailedTool,
    BigTool,
    ReceiptCardTool,
    ReceiptNoteTool,
    EchoKeyTool,
    CheckoutTool,
    AskChargeTool,
    DispatchAskTool,
  ],
})
class ShopApp {}

const serverConfig: FrontMcpConfigInput = {
  info: { name: 'idempotent-tool', version: '1.0.0' },
  apps: [ShopApp],
  elicitation: { enabled: true },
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

  it('replays the answer a Date output was sent as, which a repeat validates again', async () => {
    const first = await server.callTool('checkout', { key: 'stamp-1', amount: 0, target: 'stamp' }, alice);
    const repeat = await server.callTool('checkout', { key: 'stamp-1', amount: 0, target: 'stamp' }, alice);

    expect(first.structuredContent).toMatchObject({ inner: { count: 1 } });
    expect(repeat.structuredContent).toEqual({
      inner: (first.structuredContent as { inner: unknown }).inner,
      meta: { 'frontmcp/idempotency': { replayed: true } },
      parts: (first.structuredContent as { parts: unknown }).parts,
    });
    expect(stamps).toBe(1);
  });

  it('keeps an output its outputSchema refuses as a refusal, which a repeat gets without running the tool', async () => {
    quotes = 0;
    quoteBroken = true;
    const refused = await server.callTool('checkout', { key: 'quote-1', amount: 0, target: 'quote' }, alice);
    quoteBroken = false;
    const repeat = await server.callTool('checkout', { key: 'quote-1', amount: 0, target: 'quote' }, alice);
    const otherKey = await server.callTool('checkout', { key: 'quote-2', amount: 0, target: 'quote' }, alice);

    expect(refused.structuredContent).toEqual({ failed: 'INVALID_OUTPUT' });
    expect(repeat.structuredContent).toEqual({ failed: 'INVALID_OUTPUT' });
    expect(otherKey.structuredContent).toMatchObject({ inner: { price: 2 }, meta: null });
    expect(quotes).toBe(2);
  });

  it('sends and keeps the output a hook after execute() edited in place, checked again', async () => {
    edits = 0;
    const edited = await server.callTool('checkout', { key: 'edit-1', amount: 0, target: 'edited' }, alice);
    const repeat = await server.callTool('checkout', { key: 'edit-1', amount: 0, target: 'edited' }, alice);

    expect(edited.structuredContent).toMatchObject({ inner: { n: 2 } });
    expect(repeat.structuredContent).toMatchObject({
      inner: { n: 2 },
      meta: { 'frontmcp/idempotency': { replayed: true } },
    });
    expect(edits).toBe(1);
  });

  it('sends and keeps the output a hook after execute() repaired in place, not a refusal of the output before it', async () => {
    edits = 0;
    const repaired = await server.callTool('checkout', { key: 'repair-1', amount: 0, target: 'repaired' }, alice);
    const repeat = await server.callTool('checkout', { key: 'repair-1', amount: 0, target: 'repaired' }, alice);

    expect(repaired.structuredContent).toMatchObject({ inner: { n: 3 } });
    expect(repeat.structuredContent).toMatchObject({
      inner: { n: 3 },
      meta: { 'frontmcp/idempotency': { replayed: true } },
    });
    expect(edits).toBe(1);
  });

  it('keeps the error of a call a hook after execute() failed, which a repeat gets without running the tool', async () => {
    edits = 0;
    hookFails = true;
    const failed = await server.callTool('checkout', { key: 'hook-1', amount: 0, target: 'hook_failed' }, alice);
    hookFails = false;
    const repeat = await server.callTool('checkout', { key: 'hook-1', amount: 0, target: 'hook_failed' }, alice);

    expect(failed.structuredContent).toEqual({ failed: 'SERVER_ERROR' });
    expect(repeat.structuredContent).toEqual({ failed: 'SERVER_ERROR' });
    expect(edits).toBe(1);
  });

  it('settles the key of a call a finalize-group stage failed before finalize, with the error the caller got', async () => {
    edits = 0;
    const settled: string[] = [];
    const claim = IdempotencyLedger.prototype.claim;
    const spy = jest.spyOn(IdempotencyLedger.prototype, 'claim').mockImplementation(async function (
      this: IdempotencyLedger,
      call,
    ) {
      const claimed = await claim.call(this, call);
      if (claimed.replay) return claimed;
      return {
        ...claimed,
        complete: (output: unknown) => (settled.push('complete'), claimed.complete(output)),
        release: () => (settled.push('release'), claimed.release()),
      };
    });
    try {
      const failed = await server.callTool('checkout', { key: 'stage-1', amount: 0, target: 'stage_failed' }, alice);
      const repeat = await server.callTool('checkout', { key: 'stage-1', amount: 0, target: 'stage_failed' }, alice);

      expect(failed.structuredContent).toEqual({ failed: 'SERVER_ERROR' });
      expect(repeat.structuredContent).toEqual({ failed: 'SERVER_ERROR' });
      expect(settled).toEqual(['complete']);
      expect(edits).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('checks an output JSON cannot hold, such as a bigint, once, and replays the answer it was sent as', async () => {
    const first = await server.callTool('checkout', { key: 'big-1', amount: 0, target: 'big' }, alice);
    const repeat = await server.callTool('checkout', { key: 'big-1', amount: 0, target: 'big' }, alice);

    expect(first.structuredContent).toMatchObject({ inner: { n: 7 } });
    expect(repeat.structuredContent).toMatchObject({ inner: { n: 7 } });
    expect(bigChecks).toBe(1);
  });

  it('sends the original caller the answer its replays send, checked by the outputSchema once', async () => {
    const first = await server.callTool('checkout', { key: 'stamped-1', amount: 0, target: 'stamped' }, alice);
    const repeat = await server.callTool('checkout', { key: 'stamped-1', amount: 0, target: 'stamped' }, alice);

    expect(first.structuredContent).toMatchObject({ inner: { stamp: 1 } });
    expect(repeat.structuredContent).toMatchObject({ inner: { stamp: 1 } });
    expect(stampChecks).toBe(1);
  });

  it('answers the original call with the output it kept, without checking it again', async () => {
    const first = await server.callTool('checkout', { key: 'once-1', amount: 0, target: 'checked_once' }, alice);
    const repeat = await server.callTool('checkout', { key: 'once-1', amount: 0, target: 'checked_once' }, alice);

    expect(first.structuredContent).toMatchObject({ inner: { ok: true } });
    expect(repeat.structuredContent).toMatchObject({ inner: { ok: true } });
  });

  it("replays a UI tool's answer with its UI, rendered from the data the first call sent", async () => {
    const first = await server.callTool('checkout', { key: 'card-1', amount: 0, target: 'receipt_card' }, alice);
    const repeat = await server.callTool('checkout', { key: 'card-1', amount: 0, target: 'receipt_card' }, alice);
    type Answer = { inner: unknown; meta: Record<string, unknown>; parts: unknown };
    const original = first.structuredContent as Answer;
    const replayed = repeat.structuredContent as Answer;

    expect(original.meta['ui/html']).toContain('<b id="total">5</b>');
    expect(replayed.meta['ui/html']).toContain('<b id="total">5</b>');
    expect(replayed.meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
    expect(replayed.inner).toEqual(original.inner);
    expect(replayed.parts).toEqual(original.parts);
    expect(charges).toBe(1);
  });

  it("replays a UI tool's own text, with its UI", async () => {
    const first = await server.callTool('checkout', { key: 'note-1', amount: 0, target: 'receipt_note' }, alice);
    const repeat = await server.callTool('checkout', { key: 'note-1', amount: 0, target: 'receipt_note' }, alice);

    for (const { structuredContent } of [first, repeat]) {
      expect(structuredContent).toMatchObject({ inner: { total: 5 }, parts: [{ type: 'text', text: 'You paid 5.' }] });
      const { meta } = structuredContent as { meta: Record<string, unknown> };
      expect(meta['ui/html']).toContain('<b id="total">5</b>');
    }
    expect(charges).toBe(1);
  });

  it('keeps the key of a call waiting for an elicitation fallback, which the answer resumes and keeps', async () => {
    askedCharges = 0;
    const asked = await server.callTool('dispatch_ask', { key: 'ask-1', amount: 3 }, alice);
    const { elicitId } = asked.structuredContent as { elicitId: string };
    const other = await server.callTool('dispatch_ask', { key: 'ask-1', amount: 4 }, alice);

    const answered = await server.callTool(
      'sendElicitationResult',
      { elicitId, action: 'accept', content: { go: true } },
      alice,
    );
    const repeat = await server.callTool('dispatch_ask', { key: 'ask-1', amount: 3 }, alice);

    expect(elicitId).toEqual(expect.any(String));
    expect(other.structuredContent).toEqual({ failed: 'IDEMPOTENCY_KEY_CONFLICT' });
    expect(answered.structuredContent).toEqual({ go: true, amount: 3, charge: 1 });
    expect(repeat.structuredContent).toEqual({ elicitId: null, answer: { go: true, amount: 3, charge: 1 } });
    expect(askedCharges).toBe(1);
  });

  it('runs a call without a key every time', async () => {
    await server.callTool('charge', { amount: 1 }, alice);
    await server.callTool('charge', { amount: 1 }, alice);

    expect(charges).toBe(2);
  });
});
