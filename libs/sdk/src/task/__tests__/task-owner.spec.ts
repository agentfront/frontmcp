import { STATELESS_SESSION_ID } from '../../transport/transport.types';
import { sessionIdOfRun, taskOwnerOf } from '../task-owner';

const ISSUER = 'https://idp.example';

/** A stateless request of `sub` signed in at `ISSUER`, with a tenant when given. */
function statelessCaller(sub: string, tenant?: string) {
  return {
    sessionId: STATELESS_SESSION_ID,
    clientId: sub,
    user: { iss: ISSUER, sub },
    extra: tenant === undefined ? {} : { tenant },
  };
}

describe('the owner of a task', () => {
  it('is the session a request is served in', () => {
    expect(taskOwnerOf({ sessionId: 'session-a', clientId: 'nour' })).toBe('session-a');
  });

  it('names the server where a part for it is given, but not for a session', () => {
    const owner = taskOwnerOf(statelessCaller('nour'), 'server-a');

    expect(owner).not.toBe(taskOwnerOf(statelessCaller('nour'), 'server-b'));
    expect(owner).not.toBe(taskOwnerOf(statelessCaller('nour')));
    expect(taskOwnerOf({ sessionId: 'session-a', clientId: 'nour' }, 'server-a')).toBe('session-a');
    expect(sessionIdOfRun(taskOwnerOf(statelessCaller('auth0|nour'), 'server-a'))).toBeUndefined();
  });

  it('is the session id of its run, except where no session id has such characters', () => {
    const plain = taskOwnerOf(statelessCaller('nour-1'));

    expect(sessionIdOfRun(plain)).toBe(plain);
    expect(sessionIdOfRun('session-a')).toBe('session-a');
    expect(sessionIdOfRun('a session of a client')).toBe('a session of a client');
    expect(sessionIdOfRun(taskOwnerOf(statelessCaller('auth0|nour')))).toBeUndefined();
    expect(sessionIdOfRun(undefined)).toBeUndefined();
  });

  it('is the signed-in caller on the stateless transport, never the shared stateless id', () => {
    const owner = taskOwnerOf(statelessCaller('nour'));

    expect(owner).toMatch(/^principal:/);
    expect(owner).not.toContain(STATELESS_SESSION_ID);
    expect(taskOwnerOf(statelessCaller('nour'))).toBe(owner);
    expect(taskOwnerOf(statelessCaller('sam'))).not.toBe(owner);
  });

  it('tells the same subject of another issuer or another tenant apart', () => {
    const owner = taskOwnerOf(statelessCaller('nour'));
    const otherIssuer = { ...statelessCaller('nour'), user: { iss: 'https://other.example', sub: 'nour' } };

    expect(taskOwnerOf(otherIssuer)).not.toBe(owner);
    expect(taskOwnerOf(statelessCaller('nour', 'acme'))).not.toBe(owner);
    expect(taskOwnerOf(statelessCaller('nour', 'acme'))).not.toBe(taskOwnerOf(statelessCaller('nour', 'globex')));
  });

  it('is nobody for a stateless caller without a subject', () => {
    expect(taskOwnerOf({ sessionId: STATELESS_SESSION_ID, clientId: '' })).toBeUndefined();
    expect(taskOwnerOf({ sessionId: STATELESS_SESSION_ID, clientId: 'anon:1234' })).toBeUndefined();
    expect(taskOwnerOf(undefined)).toBeUndefined();
  });
});
