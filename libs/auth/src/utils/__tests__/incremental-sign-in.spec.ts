// Whether an "authorize this app" link asks for a sign-in, which sign-in can name its user, and who counts as that user.
import {
  checkIncrementalSignIn,
  incrementalAuthRequiresSignIn,
  isSameSubject,
  namesGrantToExpand,
  signInCanNameTicketUser,
} from '../incremental-sign-in';

describe('namesGrantToExpand', () => {
  const local = { mode: 'local', incrementalAuth: {} };
  const signedIn = { sub: 'dana', frontmcp_server: 'chat', frontmcp_grant_start: 1_700_000_000 };

  it('finds the grant of a sign-in, and that of a token this server did not issue', () => {
    expect(namesGrantToExpand(signedIn, local)).toBe(true);
    expect(namesGrantToExpand({ sub: 'dana' }, local)).toBe(true);
  });

  it('finds none in a token of this server without its start', () => {
    const { frontmcp_grant_start: _start, ...earlier } = signedIn;
    expect(namesGrantToExpand(earlier, local)).toBe(false);
    expect(namesGrantToExpand(earlier, { mode: 'local', incrementalAuth: { requireSignIn: false } })).toBe(false);
  });

  it('finds one for an anonymous caller only where nobody is asked to sign in', () => {
    const anonymous = { sub: 'anon:1', frontmcp_server: 'chat' };
    expect(namesGrantToExpand(anonymous, local)).toBe(false);
    expect(namesGrantToExpand(anonymous, { mode: 'local', incrementalAuth: { requireSignIn: false } })).toBe(true);
    expect(namesGrantToExpand(anonymous, { mode: 'remote', incrementalAuth: { requireSignIn: false } })).toBe(false);
  });
});

describe('incrementalAuthRequiresSignIn', () => {
  it('asks for a sign-in with incremental auth on, unless requireSignIn is false in local mode', () => {
    expect(incrementalAuthRequiresSignIn({ mode: 'local', incrementalAuth: { requireSignIn: true } })).toBe(true);
    expect(incrementalAuthRequiresSignIn({ mode: 'remote', incrementalAuth: { requireSignIn: true } })).toBe(true);
    expect(incrementalAuthRequiresSignIn({ mode: 'local', incrementalAuth: {} })).toBe(true);
    expect(incrementalAuthRequiresSignIn({ mode: 'remote', incrementalAuth: {} })).toBe(true);
    expect(incrementalAuthRequiresSignIn({ mode: 'local', incrementalAuth: { requireSignIn: false } })).toBe(false);
    expect(incrementalAuthRequiresSignIn({ mode: 'remote', incrementalAuth: { requireSignIn: false } })).toBe(true);
    expect(incrementalAuthRequiresSignIn({ mode: 'local' })).toBe(false);
    expect(incrementalAuthRequiresSignIn({ mode: 'remote' })).toBe(false);
    expect(
      incrementalAuthRequiresSignIn({ mode: 'local', incrementalAuth: { enabled: false, requireSignIn: true } }),
    ).toBe(false);
    expect(incrementalAuthRequiresSignIn({ mode: 'remote', incrementalAuth: { enabled: false } })).toBe(false);
    expect(incrementalAuthRequiresSignIn({ mode: 'transparent', incrementalAuth: { requireSignIn: true } })).toBe(
      false,
    );
    expect(incrementalAuthRequiresSignIn(undefined)).toBe(false);
  });
});

describe('signInCanNameTicketUser', () => {
  it("refuses in local mode a user another issuer named; remote mode's provider can name any of its users", () => {
    expect(signInCanNameTicketUser({ mode: 'local' }, {})).toBe(true);
    expect(signInCanNameTicketUser({ mode: 'local' }, { subjectIssuer: 'https://github.example.com' })).toBe(false);
    expect(signInCanNameTicketUser({ mode: 'remote' }, { subjectIssuer: 'https://partner.example.com' })).toBe(true);
  });
});

describe('isSameSubject', () => {
  const own = 'https://idp.example.com';

  it('matches the same sub named by the same issuer, counting the own issuer as none', () => {
    expect(isSameSubject({ sub: 'u1' }, { sub: 'u1', subjectIssuer: own }, own)).toBe(true);
    expect(isSameSubject({ sub: 'u1' }, { sub: 'u2' }, own)).toBe(false);
    expect(isSameSubject({ sub: 'u1', subjectIssuer: 'https://partner.example.com' }, { sub: 'u1' }, own)).toBe(false);
    expect(isSameSubject({ sub: 'u1', subjectIssuer: own }, { sub: 'u1', subjectIssuer: own })).toBe(true);
  });
});

describe('checkIncrementalSignIn', () => {
  const own = 'https://idp.example.com';

  it("accepts the link's user, and tells another user from a subject made for one sign-in alone", () => {
    expect(checkIncrementalSignIn({ sub: 'u1' }, { sub: 'u1', subjectIssuer: own }, { ownIssuer: own })).toBe(
      'accepted',
    );
    expect(checkIncrementalSignIn({ sub: 'u1' }, { sub: 'u2' }, { ownIssuer: own })).toBe('account-mismatch');
    expect(checkIncrementalSignIn({ sub: 'u1' }, { sub: 'f3c1' }, { ownIssuer: own, perSessionSubject: true })).toBe(
      'per-session-subject',
    );
    expect(
      checkIncrementalSignIn(
        { sub: 'u1', subjectIssuer: 'https://partner.example.com' },
        { sub: 'u1' },
        { ownIssuer: own },
      ),
    ).toBe('account-mismatch');
  });
});
