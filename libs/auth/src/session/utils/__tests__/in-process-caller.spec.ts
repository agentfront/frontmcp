import { anonymousScopesOf, inProcessAuthInfo } from '../in-process-caller';

describe('anonymousScopesOf', () => {
  it.each([
    ['public', { mode: 'public', anonymousScopes: ['read'] }],
    ['transparent', { mode: 'transparent', allowAnonymous: true, anonymousScopes: ['read'] }],
    ['local', { mode: 'local', anonymousScopes: ['read'] }],
  ])('gives an anonymous caller the anonymousScopes of %s mode', (_mode, options) => {
    expect(anonymousScopesOf(options)).toEqual(['read']);
  });

  it('keeps an explicit empty list, and defaults to anonymous without one', () => {
    expect(anonymousScopesOf({ mode: 'public', anonymousScopes: [] })).toEqual([]);
    expect(anonymousScopesOf({ mode: 'static' })).toEqual(['anonymous']);
    expect(anonymousScopesOf(undefined)).toEqual(['anonymous']);
  });
});

describe('inProcessAuthInfo', () => {
  const transparent = { mode: 'transparent', allowAnonymous: true, anonymousScopes: ['read'] };

  it('runs a caller that names no user as the anonymous caller of its session, with the anonymous scopes', () => {
    const info = inProcessAuthInfo(transparent, undefined, 'session-1');

    expect(info.scopes).toEqual(['read']);
    expect(info.user).toEqual({
      sub: expect.stringMatching(/^anon:[0-9a-f]{32}$/),
      iss: 'direct',
      name: 'Anonymous',
      scope: 'read',
    });
    expect(info.extra).toEqual(
      expect.objectContaining({ sessionId: 'session-1', principal: expect.objectContaining({ kind: 'anonymous' }) }),
    );
    expect(inProcessAuthInfo(transparent, undefined, 'session-1').user.sub).toBe(info.user.sub);
  });

  it('gives an anonymous caller no scope when anonymousScopes is empty', () => {
    expect(inProcessAuthInfo({ mode: 'public', anonymousScopes: [] }, undefined, 's').scopes).toEqual([]);
  });

  it('keeps the scopes and the user the caller names', () => {
    const info = inProcessAuthInfo(
      transparent,
      { token: 't', user: { sub: 'nour', scope: 'desk:read', exp: 42 }, scopes: ['desk:write'] },
      's',
    );

    expect(info).toEqual(
      expect.objectContaining({ token: 't', clientId: 'nour', scopes: ['desk:write'], expiresAt: 42 }),
    );
    expect(info.user).toEqual({ iss: 'direct', sub: 'nour', scope: 'desk:read', exp: 42 });
    expect(inProcessAuthInfo(transparent, { user: { name: 'x' } }, 's').user.sub).toBe('direct');
  });

  it('names a user without a subject by the token, when nothing else says who they are', () => {
    const subjectOf = (caller: object) =>
      inProcessAuthInfo(transparent, { user: { name: 'x' }, ...caller }, 's').user.sub;

    expect(subjectOf({ token: 't-1' })).toMatch(/^direct:[0-9a-f]{32}$/);
    expect(subjectOf({ token: 't-1' })).not.toBe(subjectOf({ token: 't-2' }));
    expect(subjectOf({ token: 't-1', extra: { userId: 'nour' } })).toBe('direct');
    expect(subjectOf({ token: 't-1', extra: { userId: '', sub: 0 } })).toBe('direct');
    expect(subjectOf({ token: 't-1', extra: { userId: '', sub: NaN } })).toBe(subjectOf({ token: 't-1' }));
  });
});
