/**
 * E2E: idempotency keys on tools/call (#1638). A client sends `_meta['frontmcp/idempotency-key']`; an `idempotent`
 * tool runs once per caller, tool, key and arguments, and a repeat gets the stored result marked as replayed.
 */
import { expect, test } from '@frontmcp/testing';

interface Charge {
  chargeId: string;
  amount: number;
  idempotencyKey: string | null;
}

test.describe('Idempotency keys E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-idempotency/src/main.ts',
    project: 'demo-e2e-idempotency',
    publicMode: true,
  });

  test('runs a repeated key once and replays the first result', async ({ mcp }) => {
    const first = await mcp.tools.call('charge_card', { amount: 40, currency: 'EUR' }, { idempotencyKey: 'order-1' });
    const repeat = await mcp.tools.call('charge_card', { amount: 40, currency: 'EUR' }, { idempotencyKey: 'order-1' });

    expect(first).toBeSuccessful();
    expect(first.json<Charge>()).toMatchObject({ amount: 40, idempotencyKey: 'order-1' });
    expect(repeat.json<Charge>().chargeId).toBe(first.json<Charge>().chargeId);
    expect(repeat.raw._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
    expect(first.raw._meta?.['frontmcp/idempotency']).toBeUndefined();
  });

  test('refuses the same key with other arguments with IDEMPOTENCY_KEY_CONFLICT', async ({ mcp }) => {
    await mcp.tools.call('charge_card', { amount: 40, currency: 'EUR' }, { idempotencyKey: 'order-2' });
    const conflict = await mcp.tools.call(
      'charge_card',
      { amount: 41, currency: 'EUR' },
      { idempotencyKey: 'order-2' },
    );

    expect(conflict).toBeError('IDEMPOTENCY_KEY_CONFLICT');
    expect(conflict.raw._meta).toMatchObject({ tool: expect.stringContaining('charge_card') });
  });

  test('stores no failed call, so the same call can be sent again', async ({ mcp }) => {
    const declined = await mcp.tools.call(
      'charge_card',
      { amount: 13, currency: 'EUR' },
      { idempotencyKey: 'order-3' },
    );
    const again = await mcp.tools.call('charge_card', { amount: 13, currency: 'EUR' }, { idempotencyKey: 'order-3' });

    expect(declined).toBeError('TOOL_ERROR');
    expect(again).toBeError('TOOL_ERROR');
    expect(again.raw._meta?.['frontmcp/idempotency']).toBeUndefined();
  });

  test('keeps the refusal of an output the schema refuses, so a repeat does not charge again', async ({ mcp }) => {
    const before = (await mcp.tools.call('charge_count', {})).json<{ count: number }>().count;
    const refused = await mcp.tools.call('misreported_charge', { amount: 8 }, { idempotencyKey: 'misreported-1' });
    const repeat = await mcp.tools.call('misreported_charge', { amount: 8 }, { idempotencyKey: 'misreported-1' });
    const after = (await mcp.tools.call('charge_count', {})).json<{ count: number }>().count;

    expect(refused).toBeError('INVALID_OUTPUT');
    expect(repeat).toBeError('INVALID_OUTPUT');
    expect(after - before).toBe(1);
  });

  test('keeps the answer a hook after execute() repaired, so a repeat replays it and does not charge again', async ({
    mcp,
  }) => {
    const before = (await mcp.tools.call('charge_count', {})).json<{ count: number }>().count;
    const first = await mcp.tools.call('repaired_charge', { amount: 6 }, { idempotencyKey: 'repaired-1' });
    const repeat = await mcp.tools.call('repaired_charge', { amount: 6 }, { idempotencyKey: 'repaired-1' });
    const after = (await mcp.tools.call('charge_count', {})).json<{ count: number }>().count;

    expect(first).toBeSuccessful();
    expect(first.raw.structuredContent).toMatchObject({ amount: 6 });
    expect(repeat).toBeSuccessful();
    expect(repeat.raw.structuredContent).toEqual(first.raw.structuredContent);
    expect(repeat.raw._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
    expect(after - before).toBe(1);
  });

  test('keeps the error of a call a hook failed after the charge, so a repeat does not charge again', async ({
    mcp,
  }) => {
    const before = (await mcp.tools.call('charge_count', {})).json<{ count: number }>().count;
    const failed = await mcp.tools.call('hook_failed_charge', { amount: 5 }, { idempotencyKey: 'hook-failed-1' });
    const repeat = await mcp.tools.call('hook_failed_charge', { amount: 5 }, { idempotencyKey: 'hook-failed-1' });
    const after = (await mcp.tools.call('charge_count', {})).json<{ count: number }>().count;

    expect(failed).toBeError();
    const code = (failed.raw._meta as { code?: string }).code;
    expect(code).toBeDefined();
    expect(repeat).toBeError(code);
    expect(after - before).toBe(1);
  });

  test('replays the connect request a hook raised after the charge, with its data, and does not charge again', async ({
    mcp,
  }) => {
    const before = (await mcp.tools.call('charge_count', {})).json<{ count: number }>().count;
    const first = await mcp.tools.call('connect_after_charge', { amount: 4 }, { idempotencyKey: 'connect-1' });
    const repeat = await mcp.tools.call('connect_after_charge', { amount: 4 }, { idempotencyKey: 'connect-1' });
    const after = (await mcp.tools.call('charge_count', {})).json<{ count: number }>().count;

    const data = { providers: ['crm'], authUrl: 'https://crm.example.com/connect' };
    expect(first).toBeError('TOOL_CREDENTIALS_REQUIRED');
    expect(first.raw._meta).toMatchObject(data);
    expect(repeat).toBeError('TOOL_CREDENTIALS_REQUIRED');
    expect(repeat.raw._meta).toMatchObject(data);
    expect(repeat.raw.content).toEqual(first.raw.content);
    expect(after - before).toBe(1);
  });

  test('replays a result whose output holds a Date, as the first call sent it', async ({ mcp }) => {
    const first = await mcp.tools.call('issue_receipt', { amount: 9 }, { idempotencyKey: 'receipt-1' });
    const repeat = await mcp.tools.call('issue_receipt', { amount: 9 }, { idempotencyKey: 'receipt-1' });

    expect(first).toBeSuccessful();
    expect(repeat).toBeSuccessful();
    expect(repeat.raw.structuredContent).toEqual(first.raw.structuredContent);
    expect(repeat.raw._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
  });

  test("replays a UI tool's result with its UI, rendered from the data the first call sent", async ({ mcp }) => {
    const first = await mcp.tools.call('receipt_card', { amount: 12 }, { idempotencyKey: 'card-1' });
    const repeat = await mcp.tools.call('receipt_card', { amount: 12 }, { idempotencyKey: 'card-1' });

    expect(first).toBeSuccessful();
    expect(first.raw._meta?.['ui/html']).toContain('<b id="receipt-amount">12</b>');
    expect(repeat.raw._meta?.['ui/html']).toContain('<b id="receipt-amount">12</b>');
    expect(repeat.raw._meta).toMatchObject({ 'frontmcp/idempotency': { replayed: true } });
    expect(repeat.raw.content).toEqual(first.raw.content);
    expect(repeat.raw.structuredContent).toEqual(first.raw.structuredContent);
  });

  test('sends the first caller the result its repeats get, checked by the output schema once', async ({ mcp }) => {
    const first = await mcp.tools.call('stamped_quote', { amount: 3 }, { idempotencyKey: 'quote-1' });
    const repeat = await mcp.tools.call('stamped_quote', { amount: 3 }, { idempotencyKey: 'quote-1' });

    expect(first).toBeSuccessful();
    expect(first.json<{ price: number; stamp: number }>().price).toBe(6);
    expect(repeat.raw.structuredContent).toEqual(first.raw.structuredContent);
  });

  test('runs every call without a key', async ({ mcp }) => {
    const first = await mcp.tools.call('charge_card', { amount: 5, currency: 'EUR' });
    const second = await mcp.tools.call('charge_card', { amount: 5, currency: 'EUR' });

    expect(first.json<Charge>().idempotencyKey).toBeNull();
    expect(second.json<Charge>().chargeId).not.toBe(first.json<Charge>().chargeId);
  });

  test("keeps one anonymous session's results from another session with the same key", async ({ mcp, server }) => {
    const mine = await mcp.tools.call('charge_card', { amount: 7, currency: 'EUR' }, { idempotencyKey: 'shared' });
    const other = await server.createClient();
    try {
      const theirs = await other.tools.call(
        'charge_card',
        { amount: 7, currency: 'EUR' },
        { idempotencyKey: 'shared' },
      );

      expect(theirs.json<Charge>().chargeId).not.toBe(mine.json<Charge>().chargeId);
      expect(theirs.raw._meta?.['frontmcp/idempotency']).toBeUndefined();
    } finally {
      await other.disconnect();
    }
  });

  test('refuses a key that is not printable ASCII with -32602', async ({ mcp }) => {
    const result = await mcp.tools.call('charge_card', { amount: 1, currency: 'EUR' }, { idempotencyKey: 'has space' });

    expect(result).toBeError(-32602);
  });
});
