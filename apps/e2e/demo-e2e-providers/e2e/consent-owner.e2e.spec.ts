/**
 * The vault a credential factory gets binds a consented tool to the app that registered it: consent to
 * `billing.eu.charge` counts for the app `billing.eu`, not for `billing`, whose id leads it, even in a vault entry
 * that has met neither app.
 */
import { expect, test } from '@frontmcp/testing';

test.describe("a credential factory's vault and consent", () => {
  test.use({
    server: 'apps/e2e/demo-e2e-providers/src/consent-owner.main.ts',
    project: 'demo-e2e-providers',
    publicMode: true,
  });

  test('counts a consent for the app that registered the tool only', async ({ mcp }) => {
    const result = await mcp.tools.call('refund', {});

    expect(result).toBeSuccessful();
    expect(result.json()).toEqual({ token: 'billing=false;billing.eu=true' });
  });
});
