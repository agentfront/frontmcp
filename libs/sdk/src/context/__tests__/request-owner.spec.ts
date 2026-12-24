import { type AuthInfo } from '@frontmcp/protocol';

import { isOtherCaller } from '../request-owner';
import { describeRequestOwner } from './request-owner.suite';

describeRequestOwner("Node's AsyncLocalStorage");

describe('isOtherCaller', () => {
  const ISSUER = 'https://idp.example';
  const caller = (sub: string, extra: Record<string, unknown> = {}, iss?: string) =>
    ({ clientId: sub, user: { sub, ...(iss && { iss }) }, extra }) as Partial<AuthInfo>;

  it.each<[string, Partial<AuthInfo>, Partial<AuthInfo> | undefined, boolean]>([
    ['two subjects', caller('ada'), caller('bob'), true],
    ['one subject', caller('ada'), caller('ada'), false],
    ['one subject named in other places', { clientId: 'ada' }, { extra: { user: { sub: 'ada' } } }, false],
    ['two subjects named in other places', { clientId: 'ada' }, { extra: { user: { sub: 'bob' } } }, true],
    ['one subject of two issuers', caller('ada', {}, ISSUER), caller('ada', {}, 'https://other.example'), true],
    ['one issuer spelled with a slash', caller('ada', {}, ISSUER), caller('ada', {}, `${ISSUER}/`), false],
    [
      'an issuer session verification recorded',
      caller('ada', { principalIssuer: 'https://other.example' }, ISSUER),
      caller('ada', {}, ISSUER),
      true,
    ],
    [
      'one subject, once from a token without an issuer',
      caller('ada', { principalIssuer: '' }),
      caller('ada', {}, ISSUER),
      true,
    ],
    [
      'one subject from two tokens without an issuer',
      caller('ada', { principalIssuer: '' }),
      caller('ada', { principalIssuer: '' }),
      false,
    ],
    [
      'one subject at two sign-ins',
      caller('ada', { signInIssuer: ISSUER }),
      caller('ada', { signInIssuer: `${ISSUER}/desk` }),
      true,
    ],
    [
      'one user of a sign-in, with and without the issuer in the claims',
      caller('ada', { signInIssuer: ISSUER }),
      caller('ada', { signInIssuer: ISSUER }, ISSUER),
      false,
    ],
    ['an issuer only one side knows', caller('ada', {}, ISSUER), caller('ada'), false],
    ['two tenants', caller('ada', { tenant: 'acme' }), caller('ada', { tenant: 'globex' }), true],
    ['one tenant', caller('ada', { tenant: 'acme' }), caller('ada', { tenant: 'acme' }), false],
    ['a tenant only one side knows', caller('ada', { tenant: 'acme' }), caller('ada'), false],
    ['a caller and nobody', caller('ada'), {}, false],
    ['a caller and no auth info', caller('ada'), undefined, false],
    ['a caller and an anonymous one', caller('ada'), caller('anon:1'), true],
    ['an anonymous caller and nobody', caller('anon:1'), {}, false],
    ['two anonymous callers', caller('anon:1'), caller('anon:2'), false],
  ])('%s', (_case, a, b, expected) => {
    expect(isOtherCaller(a, b)).toBe(expected);
    expect(isOtherCaller(b, a)).toBe(expected);
  });
});
