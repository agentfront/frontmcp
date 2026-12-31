import { STATELESS_SESSION_ID } from '../../transport/transport.types';
import { sessionOfTaskOwner, taskOwnerOf as taskOwnerAt } from '../task-owner';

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

const taskOwnerOf = (authInfo: Parameters<typeof taskOwnerAt>[0]) => taskOwnerAt(authInfo, 'desk');

describe('the owner of a task', () => {
  it('is the session a request is served in', () => {
    expect(taskOwnerOf({ sessionId: 'session-a', clientId: 'nour' })).toBe('session-a');
  });

  it('names a session only when it is one', () => {
    expect(sessionOfTaskOwner('session-a')).toBe('session-a');
    expect(sessionOfTaskOwner(taskOwnerOf(statelessCaller('auth0|nour')) ?? '')).toBeUndefined();
  });

  it('is the signed-in caller on the stateless transport, never the shared stateless id', () => {
    const owner = taskOwnerOf(statelessCaller('nour'));

    expect(owner).toMatch(/^principal:/);
    expect(owner).not.toContain(STATELESS_SESSION_ID);
    expect(taskOwnerOf(statelessCaller('nour'))).toBe(owner);
    expect(taskOwnerOf(statelessCaller('sam'))).not.toBe(owner);
  });

  it('is the signed-in caller of a request the fetch handler serves outside a session', () => {
    const request = { ...statelessCaller('nour'), sessionId: 'web:0b6a1f0e-5a43-4c1f-9d57-6f1f0c2f7a11' };

    expect(taskOwnerOf(request)).toBe(taskOwnerOf(statelessCaller('nour')));
    expect(taskOwnerOf({ ...statelessCaller('anon:1234'), sessionId: request.sessionId })).toBeUndefined();
    expect(taskOwnerOf({ ...request, sessionId: 'web:front-desk' })).toBe('web:front-desk');
  });

  it('tells the same subject of another issuer or another tenant apart', () => {
    const owner = taskOwnerOf(statelessCaller('nour'));
    const otherIssuer = { ...statelessCaller('nour'), user: { iss: 'https://other.example', sub: 'nour' } };

    expect(taskOwnerOf(otherIssuer)).not.toBe(owner);
    expect(taskOwnerOf(statelessCaller('nour', 'acme'))).not.toBe(owner);
    expect(taskOwnerOf(statelessCaller('nour', 'acme'))).not.toBe(taskOwnerOf(statelessCaller('nour', 'globex')));
  });

  it('is another one on another server, for a signed-in caller', () => {
    expect(taskOwnerAt(statelessCaller('nour'), 'support')).toMatch(/^principal:/);
    expect(taskOwnerAt(statelessCaller('nour'), 'support')).not.toBe(taskOwnerAt(statelessCaller('nour'), 'desk'));
  });

  it('is nobody for a stateless caller without a subject', () => {
    expect(taskOwnerOf({ sessionId: STATELESS_SESSION_ID, clientId: '' })).toBeUndefined();
    expect(taskOwnerOf({ sessionId: STATELESS_SESSION_ID, clientId: 'anon:1234' })).toBeUndefined();
    expect(taskOwnerOf(undefined)).toBeUndefined();
  });
});
