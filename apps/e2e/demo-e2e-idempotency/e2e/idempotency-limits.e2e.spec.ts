/**
 * E2E: `idempotency.maxResultBytes`. The key of a call with a larger result is remembered without the result.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Idempotency limits E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-idempotency/src/main.ts',
    project: 'demo-e2e-idempotency',
    publicMode: true,
    env: { IDEMPOTENCY_MAX_RESULT_BYTES: '20' },
  });

  test('answers a repeat IDEMPOTENCY_RESULT_NOT_KEPT and does not charge again', async ({ mcp }) => {
    const count = async () => (await mcp.tools.call('charge_count', {})).json<{ count: number }>().count;
    const before = await count();
    const first = await mcp.tools.call('charge_card', { amount: 40, currency: 'EUR' }, { idempotencyKey: 'order-1' });
    const repeat = await mcp.tools.call('charge_card', { amount: 40, currency: 'EUR' }, { idempotencyKey: 'order-1' });

    expect(first).toBeSuccessful();
    expect(repeat).toBeError('IDEMPOTENCY_RESULT_NOT_KEPT');
    expect((await count()) - before).toBe(1);
  });
});
