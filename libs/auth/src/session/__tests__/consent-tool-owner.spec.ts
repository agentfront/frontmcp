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
});
