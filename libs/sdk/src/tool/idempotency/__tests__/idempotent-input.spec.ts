/**
 * An idempotent call that asks for input under protocol 2026-07-28 keeps its key for the retry that brings the input:
 * the retry resumes from the output execute() returned, and never runs a tool that returned again. A call refused
 * after the tool ran replays the answer the caller got, the pages it asks the user to open included.
 */
import 'reflect-metadata';

import { z } from '@frontmcp/lazy-zod';

import {
  createTestFetchServer,
  createTestJwtIssuer,
  rpc20260728,
  type JsonRpcMessage,
  type TestFetchServer,
} from '../../../__test-utils__/helpers/mcp-20260728.helpers';
import { App, Tool, ToolContext } from '../../../common';
import { ToolCredentialsRequiredError } from '../../../errors';
import { ToolHook } from '../../../index';

const CONNECT_URL = 'https://server.example/oauth/connect?token=signed';
let charges = 0;
let asked = 0;

@Tool({ name: 'charge_then_ask', inputSchema: { amount: z.number() }, idempotent: true })
class ChargeThenAskTool extends ToolContext {
  async execute(input: { amount: number }) {
    charges += 1;
    return { chargeId: `ch_${charges}`, amount: input.amount };
  }

  @ToolHook.Did('execute')
  async askForReceipt() {
    // A replay sends the answer the call kept, which has its receipt
    if (this.output === undefined) return;
    const answer = await this.elicit('Send a receipt?', z.object({ receipt: z.boolean() }));
    (this.output as { receipt?: boolean }).receipt = answer.content?.receipt === true;
  }
}

@Tool({ name: 'ask_then_charge', inputSchema: { amount: z.number() }, idempotent: true })
class AskThenChargeTool extends ToolContext {
  async execute(input: { amount: number }) {
    asked += 1;
    const answer = await this.elicit('Charge the card?', z.object({ confirmed: z.boolean() }));
    charges += 1;
    return { charged: answer.content?.confirmed === true, amount: input.amount };
  }
}

@Tool({ name: 'charge_then_connect', inputSchema: {}, idempotent: true })
class ChargeThenConnectTool extends ToolContext {
  async execute() {
    charges += 1;
    return { chargeId: `ch_${charges}` };
  }

  @ToolHook.Did('execute')
  connect() {
    throw new ToolCredentialsRequiredError({
      toolId: 'shop.charge_then_connect',
      providers: ['crm'],
      authUrl: CONNECT_URL,
    });
  }
}

@Tool({ name: 'bigint_then_ask', inputSchema: {}, idempotent: true })
class BigintThenAskTool extends ToolContext {
  async execute() {
    charges += 1;
    return { units: BigInt(7) };
  }

  @ToolHook.Did('execute')
  async askForReceipt() {
    await this.elicit('Send a receipt?', z.object({ receipt: z.boolean() }));
  }
}

@Tool({ name: 'fee_then_tip', inputSchema: { amount: z.number() }, idempotent: true })
class FeeThenTipTool extends ToolContext {
  async execute(input: { amount: number }) {
    charges += 1;
    return { total: input.amount };
  }

  @ToolHook.Did('execute')
  async addFeeThenAskForTip() {
    if (this.output === undefined) return;
    const bill = this.output as { total: number; tip?: number };
    // Edits the output in place, then asks: the resumed hook must start from the output execute() returned
    bill.total += 5;
    const answer = await this.elicit('Add a tip?', z.object({ tip: z.number() }));
    bill.tip = answer.content?.tip;
  }
}

const amountOf = z.object({ value: z.number() });

@Tool({ name: 'quantity_then_tip', inputSchema: {}, idempotent: true })
class QuantityThenTipTool extends ToolContext {
  async execute() {
    const quantity = await this.elicit('How many?', amountOf);
    charges += 1;
    return { quantity: quantity.content?.value };
  }

  @ToolHook.Did('execute')
  async askForTip() {
    if (this.output === undefined) return;
    // Asks with the same schema as execute() did: only its key tells the two answers apart
    const tip = await this.elicit('Add a tip?', amountOf);
    (this.output as { tip?: number }).tip = tip.content?.value;
  }
}

@App({
  id: 'shop',
  name: 'Shop',
  tools: [
    ChargeThenAskTool,
    AskThenChargeTool,
    ChargeThenConnectTool,
    BigintThenAskTool,
    FeeThenTipTool,
    QuantityThenTipTool,
  ],
})
class ShopApp {}

const FORM_ELICITATION = { elicitation: { form: {} } };
const URL_ELICITATION = { elicitation: { form: {}, url: {} } };

interface InputRequired {
  resultType?: string;
  inputRequests?: Record<string, { params: Record<string, unknown> }>;
  requestState?: string;
}

describe('idempotent calls that ask for input under MCP 2026-07-28', () => {
  let server: TestFetchServer;
  let token: string;

  beforeAll(async () => {
    const issuer = await createTestJwtIssuer();
    server = await createTestFetchServer({
      info: { name: 'idempotent-input', version: '1.0.0' },
      apps: [ShopApp],
      elicitation: { enabled: true },
      auth: {
        mode: 'transparent',
        provider: issuer.issuer,
        providerConfig: { jwks: issuer.jwks },
        requireAudience: false,
      },
    });
    token = await issuer.sign({}, 'alice');
  });

  beforeEach(() => {
    charges = 0;
    asked = 0;
  });

  async function call(
    name: string,
    params: Record<string, unknown>,
    key: string,
    capabilities: Record<string, unknown> = FORM_ELICITATION,
  ): Promise<JsonRpcMessage> {
    const { message } = await rpc20260728(
      server.handler,
      'tools/call',
      { name, ...params },
      { capabilities, headers: { authorization: `Bearer ${token}` }, meta: { 'frontmcp/idempotency-key': key } },
    );
    return message;
  }

  /** The retry of an input request, with `content` as the answer to its only question. */
  async function answer(name: string, args: unknown, key: string, asking: JsonRpcMessage, content: unknown) {
    const request = asking.result as InputRequired;
    const [inputKey] = Object.keys(request.inputRequests ?? {});
    return call(
      name,
      {
        arguments: args,
        inputResponses: { [inputKey]: { action: 'accept', content } },
        requestState: request.requestState,
      },
      key,
    );
  }

  it('resumes a hook after execute() that asked for input, without running the tool again', async () => {
    const asking = await call('charge_then_ask', { arguments: { amount: 5 } }, 'receipt-1');
    expect((asking.result as InputRequired).resultType).toBe('input_required');

    const answered = await answer('charge_then_ask', { amount: 5 }, 'receipt-1', asking, { receipt: true });
    const repeat = await call('charge_then_ask', { arguments: { amount: 5 } }, 'receipt-1');

    expect(answered.result?.['structuredContent']).toEqual({ chargeId: 'ch_1', amount: 5, receipt: true });
    expect(repeat.result?.['structuredContent']).toEqual({ chargeId: 'ch_1', amount: 5, receipt: true });
    expect(repeat.result?.['_meta']).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
    expect(charges).toBe(1);
  });

  it('resumes a hook that edited the output in place before it asked from the output execute() returned', async () => {
    const asking = await call('fee_then_tip', { arguments: { amount: 10 } }, 'fee-1');
    expect((asking.result as InputRequired).resultType).toBe('input_required');

    const answered = await answer('fee_then_tip', { amount: 10 }, 'fee-1', asking, { tip: 2 });
    const repeat = await call('fee_then_tip', { arguments: { amount: 10 } }, 'fee-1');

    expect(answered.result?.['structuredContent']).toEqual({ total: 15, tip: 2 });
    expect(repeat.result?.['structuredContent']).toEqual({ total: 15, tip: 2 });
    expect(charges).toBe(1);
  });

  it("numbers a resumed hook's input request as the first run did, so it gets its own answer", async () => {
    const quantity = await call('quantity_then_tip', { arguments: {} }, 'tip-2');
    expect(Object.keys((quantity.result as InputRequired).inputRequests ?? {})).toEqual(['elicitation-1']);
    const tip = await answer('quantity_then_tip', {}, 'tip-2', quantity, { value: 3 });
    expect(Object.keys((tip.result as InputRequired).inputRequests ?? {})).toEqual(['elicitation-2']);

    const answered = await answer('quantity_then_tip', {}, 'tip-2', tip, { value: 7 });

    expect(answered.result?.['structuredContent']).toEqual({ quantity: 3, tip: 7 });
    expect(charges).toBe(1);
  });

  it('keeps the key of a call execute() asked input for, bound to its arguments, until the input comes', async () => {
    const asking = await call('ask_then_charge', { arguments: { amount: 7 } }, 'confirm-1');
    expect((asking.result as InputRequired).resultType).toBe('input_required');

    const other = await call('ask_then_charge', { arguments: { amount: 8 } }, 'confirm-1');
    const answered = await answer('ask_then_charge', { amount: 7 }, 'confirm-1', asking, { confirmed: true });
    const repeat = await call('ask_then_charge', { arguments: { amount: 7 } }, 'confirm-1');

    expect(other.result?.['_meta']).toMatchObject({ code: 'IDEMPOTENCY_KEY_CONFLICT' });
    expect(answered.result?.['structuredContent']).toEqual({ charged: true, amount: 7 });
    expect(repeat.result?.['_meta']).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
    expect(charges).toBe(1);
    expect(asked).toBe(2);
  });

  it('never runs a tool again whose checkpoint the ledger could not store, and refuses the retry', async () => {
    const asking = await call('bigint_then_ask', { arguments: {} }, 'bigint-1');
    expect((asking.result as InputRequired).resultType).toBe('input_required');

    const answered = await answer('bigint_then_ask', {}, 'bigint-1', asking, { receipt: true });

    expect(answered.result).toMatchObject({ isError: true });
    expect(charges).toBe(1);
  });

  it("replays a refusal after the tool ran with the error's data and its connect link", async () => {
    const first = await call('charge_then_connect', { arguments: {} }, 'connect-1');
    const repeat = await call('charge_then_connect', { arguments: {} }, 'connect-1');

    const meta = {
      code: 'TOOL_CREDENTIALS_REQUIRED',
      tool: 'shop.charge_then_connect',
      providers: ['crm'],
      authUrl: CONNECT_URL,
    };
    expect(first.result).toMatchObject({ isError: true, _meta: meta });
    expect(repeat.result).toMatchObject({ isError: true, _meta: meta });
    expect(repeat.result?.['content']).toEqual(first.result?.['content']);
    expect((repeat.result?.['_meta'] as { errorId: string }).errorId).toBe(
      (first.result?.['_meta'] as { errorId: string }).errorId,
    );
    expect(charges).toBe(1);
  });

  it('replays the connect page a URL-capable client was asked to open after the tool ran', async () => {
    const first = await call('charge_then_connect', { arguments: {} }, 'connect-2', URL_ELICITATION);
    const repeat = await call('charge_then_connect', { arguments: {} }, 'connect-2', URL_ELICITATION);

    const page = { mode: 'url', url: CONNECT_URL };
    expect((first.result as InputRequired).inputRequests?.['connect-crm']?.params).toMatchObject(page);
    expect((repeat.result as InputRequired).inputRequests?.['connect-crm']?.params).toMatchObject(page);
    expect(charges).toBe(1);
  });
});
