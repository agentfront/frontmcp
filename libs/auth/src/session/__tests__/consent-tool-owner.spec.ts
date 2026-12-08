import { isConsentedToolOfApp } from '../consent-tool-owner';

describe('isConsentedToolOfApp', () => {
  it("counts a tool id of an app's, in the 2.0 and the 1.x form", () => {
    expect(isConsentedToolOfApp('billing.charge', 'billing', [])).toBe(true);
    expect(isConsentedToolOfApp('billing:charge', 'billing', [])).toBe(true);
    expect(isConsentedToolOfApp('ops.charge', 'billing', [])).toBe(false);
  });

  it('gives a tool id to the longest known app id it starts with', () => {
    const known = ['billing', 'billing.eu'];

    expect(isConsentedToolOfApp('billing.eu.charge', 'billing', known)).toBe(false);
    expect(isConsentedToolOfApp('billing.eu.charge', 'billing.eu', known)).toBe(true);
    expect(isConsentedToolOfApp('billing.eu:charge', 'billing', known)).toBe(false);
    expect(isConsentedToolOfApp('billing.refund', 'billing', known)).toBe(true);
  });

  it('keeps a dotted tool name of an app no longer known app id claims', () => {
    expect(isConsentedToolOfApp('billing.eu.charge', 'billing', ['billing', 'ops'])).toBe(true);
  });

  it('lets the registered owner decide when it knows the tool, whatever app ids the id starts with', () => {
    const ownerOf = (toolId: string) => ({ 'billing.eu.charge': 'billing.eu', refund: 'billing' })[toolId];

    expect(isConsentedToolOfApp('billing.eu.charge', 'billing', [], ownerOf)).toBe(false);
    expect(isConsentedToolOfApp('billing.eu.charge', 'billing.eu', [], ownerOf)).toBe(true);
    expect(isConsentedToolOfApp('refund', 'billing', [], ownerOf)).toBe(true);
  });

  it('reads the id by its form when the registered owner does not know it, the 1.x form included', () => {
    const ownerOf = () => undefined;

    expect(isConsentedToolOfApp('billing:charge', 'billing', [], ownerOf)).toBe(true);
    expect(isConsentedToolOfApp('billing.retired_tool', 'billing', [], ownerOf)).toBe(true);
  });
});
