/**
 * Unit tests for incremental-authorization ticket signing (GHSA-2c4g-9c8x-6m8g).
 *
 * The ticket is the ONLY thing that authorizes `/oauth/authorize` to skip the
 * login step, so the negative cases here are the security contract: a forged,
 * tampered, expired, or wrong-secret ticket must verify as `null` and leave the
 * caller on the ordinary login path.
 */
import { signData } from '@frontmcp/utils';

import { qualifiedUser } from '../../utils/user-store-owner';
import {
  DEFAULT_INCREMENTAL_TICKET_TTL_MS,
  INCREMENTAL_AUTH_TICKET_KIND,
  incrementalAuthTicketOwner,
  openIncrementalAuthTicketProfile,
  signIncrementalAuthTicket,
  verifyIncrementalAuthTicket,
} from '../incremental-auth-ticket';

const SECRET = 'unit-test-signing-secret';

describe('signIncrementalAuthTicket / verifyIncrementalAuthTicket', () => {
  it('round-trips the signed payload', () => {
    const token = signIncrementalAuthTicket({ sub: 'user-1', appId: 'Tasks', toolId: 'Tasks:create' }, SECRET);
    const payload = verifyIncrementalAuthTicket(token, SECRET);

    expect(payload).not.toBeNull();
    expect(payload?.sub).toBe('user-1');
    expect(payload?.appId).toBe('Tasks');
    expect(payload?.toolId).toBe('Tasks:create');
    expect(typeof payload?.jti).toBe('string');
  });

  it('carries the endpoint it was minted for, and omits it when none is given', () => {
    const bound = signIncrementalAuthTicket({ sub: 'u', appId: 'B', audience: 'https://mcp.example.com' }, SECRET);
    const unbound = signIncrementalAuthTicket({ sub: 'u', appId: 'B' }, SECRET);

    expect(verifyIncrementalAuthTicket(bound, SECRET)?.aud).toBe('https://mcp.example.com');
    expect(verifyIncrementalAuthTicket(unbound, SECRET)).not.toHaveProperty('aud');
  });

  it('carries the issuer that named the subject, and omits it when none is given', () => {
    const named = signIncrementalAuthTicket({ sub: 'u', subjectIssuer: 'https://partner.example', appId: 'B' }, SECRET);
    const unnamed = signIncrementalAuthTicket({ sub: 'u', appId: 'B' }, SECRET);

    expect(verifyIncrementalAuthTicket(named, SECRET)?.subjectIssuer).toBe('https://partner.example');
    expect(verifyIncrementalAuthTicket(unnamed, SECRET)).not.toHaveProperty('subjectIssuer');
  });

  it('carries the client it was made for and the qualified owner, and omits both when none is given', () => {
    const owner = qualifiedUser('u', 'issuer|tenant|u');
    const bound = verifyIncrementalAuthTicket(
      signIncrementalAuthTicket({ sub: 'u', appId: 'B', clientId: 'desk', owner }, SECRET),
      SECRET,
    );
    const plain = verifyIncrementalAuthTicket(signIncrementalAuthTicket({ sub: 'u', appId: 'B' }, SECRET), SECRET);

    expect(bound?.clientId).toBe('desk');
    expect(bound && incrementalAuthTicketOwner(bound)).toEqual(owner);
    expect(plain).not.toHaveProperty('clientId');
    expect(plain).not.toHaveProperty('qualified');
    expect(plain && incrementalAuthTicketOwner(plain)).toBe('u');
  });

  it('refuses a ticket whose client or owner is not a string', () => {
    const badClient = signIncrementalAuthTicket({ sub: 'u', appId: 'B', clientId: 7 as never }, SECRET);

    expect(verifyIncrementalAuthTicket(badClient, SECRET)).toBeNull();
  });

  it('names the grant whose provider tokens it carries over only beside its client, and refuses a malformed one', () => {
    const grant = { sub: 'u', appId: 'B', authorizationId: 'auth-1' };
    const bound = signIncrementalAuthTicket({ ...grant, clientId: 'desk' }, SECRET);
    const withoutClient = signIncrementalAuthTicket(grant, SECRET);
    const malformed = signIncrementalAuthTicket({ ...grant, clientId: 'desk', authorizationId: 7 as never }, SECRET);

    expect(verifyIncrementalAuthTicket(bound, SECRET)?.authorizationId).toBe('auth-1');
    expect(verifyIncrementalAuthTicket(withoutClient, SECRET)).not.toHaveProperty('authorizationId');
    expect(verifyIncrementalAuthTicket(malformed, SECRET)).toBeNull();
  });

  it('carries who named the subject, and refuses a ticket naming anyone else', () => {
    const named = signIncrementalAuthTicket({ sub: 'u', subjectOrigin: 'server', appId: 'B' }, SECRET);
    const unknown = signIncrementalAuthTicket({ sub: 'u', subjectOrigin: 'someone' as never, appId: 'B' }, SECRET);

    expect(verifyIncrementalAuthTicket(named, SECRET)?.subjectOrigin).toBe('server');
    expect(verifyIncrementalAuthTicket(unknown, SECRET)).toBeNull();
  });

  it('carries the times of the grant it expands, and omits them when they are not known', () => {
    const signed = (grantTimes: unknown) =>
      signIncrementalAuthTicket({ sub: 'u', appId: 'B', grantTimes: grantTimes as never }, SECRET);
    const times = { startedAt: 1_700_000_000_000, signedInAt: 1_690_000_000_000 };

    expect(verifyIncrementalAuthTicket(signed(times), SECRET)?.grantTimes).toEqual(times);
    expect(verifyIncrementalAuthTicket(signed({ startedAt: 1 }), SECRET)?.grantTimes).toEqual({ startedAt: 1 });
    expect(verifyIncrementalAuthTicket(signed(undefined), SECRET)).not.toHaveProperty('grantTimes');
    for (const notTimes of ['today', null, {}, { startedAt: 'today' }, { startedAt: 1, signedInAt: 'today' }]) {
      expect(verifyIncrementalAuthTicket(signed(notTimes), SECRET)).toBeNull();
    }
  });

  it('marks the ticket with its kind, and refuses a payload signed with the secret that is not a ticket', () => {
    const token = signIncrementalAuthTicket({ sub: 'u', appId: 'B' }, SECRET);
    const unmarked = Buffer.from(
      signData({ sub: 'u', appId: 'B', jti: 'j', exp: Date.now() + 60_000 }, { secret: SECRET }),
      'utf8',
    ).toString('base64url');
    const otherKind = Buffer.from(
      signData(
        { kind: 'credential-resume', sub: 'u', appId: 'B', jti: 'j', exp: Date.now() + 60_000 },
        { secret: SECRET },
      ),
      'utf8',
    ).toString('base64url');

    expect(verifyIncrementalAuthTicket(token, SECRET)?.kind).toBe(INCREMENTAL_AUTH_TICKET_KIND);
    expect(verifyIncrementalAuthTicket(unmarked, SECRET)).toBeNull();
    expect(verifyIncrementalAuthTicket(otherKind, SECRET)).toBeNull();
  });

  it('carries prior app ids forward', () => {
    const token = signIncrementalAuthTicket({ sub: 'u', appId: 'B', priorAppIds: ['A'] }, SECRET);
    expect(verifyIncrementalAuthTicket(token, SECRET)?.priorAppIds).toEqual(['A']);
  });

  it('mints a distinct jti per ticket so each can be claimed once', () => {
    const first = verifyIncrementalAuthTicket(signIncrementalAuthTicket({ sub: 'u', appId: 'B' }, SECRET), SECRET);
    const second = verifyIncrementalAuthTicket(signIncrementalAuthTicket({ sub: 'u', appId: 'B' }, SECRET), SECRET);

    expect(first?.jti).not.toBe(second?.jti);
  });

  it('defaults to the documented TTL', () => {
    const before = Date.now();
    const payload = verifyIncrementalAuthTicket(signIncrementalAuthTicket({ sub: 'u', appId: 'B' }, SECRET), SECRET);

    if (!payload) throw new Error('expected a verifiable ticket');
    expect(payload.exp).toBeGreaterThanOrEqual(before + DEFAULT_INCREMENTAL_TICKET_TTL_MS - 1000);
    expect(payload.exp).toBeLessThanOrEqual(Date.now() + DEFAULT_INCREMENTAL_TICKET_TTL_MS);
  });

  it('rejects a ticket signed with a different secret', () => {
    const token = signIncrementalAuthTicket({ sub: 'u', appId: 'B' }, SECRET);
    expect(verifyIncrementalAuthTicket(token, 'other-secret')).toBeNull();
  });

  it('rejects a tampered subject', () => {
    const token = signIncrementalAuthTicket({ sub: 'victim', appId: 'B' }, SECRET);
    const decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as {
      data: { sub: string };
    };
    decoded.data.sub = 'attacker';
    const forged = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url');

    expect(verifyIncrementalAuthTicket(forged, SECRET)).toBeNull();
  });

  it('rejects an expired ticket', () => {
    const token = signIncrementalAuthTicket({ sub: 'u', appId: 'B', ttlMs: 1000 }, SECRET);
    expect(verifyIncrementalAuthTicket(token, SECRET, Date.now() + 5000)).toBeNull();
  });

  it('rejects garbage, empty, and non-base64url input', () => {
    expect(verifyIncrementalAuthTicket('', SECRET)).toBeNull();
    expect(verifyIncrementalAuthTicket('not-a-ticket', SECRET)).toBeNull();
    expect(verifyIncrementalAuthTicket('{}', SECRET)).toBeNull();
  });

  it('rejects a correctly-signed payload whose shape is wrong', () => {
    // An attacker with the secret is out of scope, but a malformed payload from
    // an older/newer format must not be accepted as a valid identity claim.
    const encode = (payload: Record<string, unknown>): string =>
      Buffer.from(signData({ kind: INCREMENTAL_AUTH_TICKET_KIND, ...payload }, { secret: SECRET }), 'utf8').toString(
        'base64url',
      );

    expect(verifyIncrementalAuthTicket(encode({ appId: 'B', jti: 'j', exp: Date.now() + 1000 }), SECRET)).toBeNull();
    expect(
      verifyIncrementalAuthTicket(encode({ sub: '', appId: 'B', jti: 'j', exp: Date.now() + 1000 }), SECRET),
    ).toBeNull();
    expect(verifyIncrementalAuthTicket(encode({ sub: 'u', jti: 'j', exp: Date.now() + 1000 }), SECRET)).toBeNull();
    expect(verifyIncrementalAuthTicket(encode({ sub: 'u', appId: 'B', exp: Date.now() + 1000 }), SECRET)).toBeNull();
    expect(verifyIncrementalAuthTicket(encode({ sub: 'u', appId: 'B', jti: 'j', exp: 'soon' }), SECRET)).toBeNull();
    expect(verifyIncrementalAuthTicket(encode({ sub: 'u', appId: 'B', jti: 'j', exp: Number.NaN }), SECRET)).toBeNull();
    expect(
      verifyIncrementalAuthTicket(
        encode({ sub: 'u', appId: 'B', jti: 'j', exp: Date.now() + 1000, priorAppIds: [1] }),
        SECRET,
      ),
    ).toBeNull();
    expect(
      verifyIncrementalAuthTicket(
        encode({ sub: 'u', appId: 'B', jti: 'j', exp: Date.now() + 1000, profile: 1 }),
        SECRET,
      ),
    ).toBeNull();
    expect(
      verifyIncrementalAuthTicket(encode({ sub: 'u', appId: 'B', jti: 'j', exp: Date.now() + 1000, aud: 1 }), SECRET),
    ).toBeNull();
  });
});

describe('openIncrementalAuthTicketProfile', () => {
  it("carries the subject's email and name, sealed rather than readable in the URL", () => {
    const token = signIncrementalAuthTicket(
      { sub: 'user-1', appId: 'B', email: 'ada@example.com', name: 'Ada Lovelace' },
      SECRET,
    );
    const payload = verifyIncrementalAuthTicket(token, SECRET);
    if (!payload) throw new Error('expected a verifiable ticket');

    expect(Buffer.from(token, 'base64url').toString('utf8')).not.toContain('ada@example.com');
    expect(openIncrementalAuthTicketProfile(payload, SECRET)).toEqual({
      sub: 'user-1',
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    });
  });

  it("carries the custom claims of the subject's sign-in, sealed rather than readable in the URL", () => {
    const token = signIncrementalAuthTicket(
      { sub: 'user-1', appId: 'B', claims: { org_id: 'acme', roles_in_org: ['admin'] } },
      SECRET,
    );
    const payload = verifyIncrementalAuthTicket(token, SECRET);
    if (!payload) throw new Error('expected a verifiable ticket');

    expect(Buffer.from(token, 'base64url').toString('utf8')).not.toContain('acme');
    expect(openIncrementalAuthTicketProfile(payload, SECRET)).toEqual({
      sub: 'user-1',
      claims: { org_id: 'acme', roles_in_org: ['admin'] },
    });
  });

  it('is undefined for a ticket without a profile', () => {
    const payload = verifyIncrementalAuthTicket(signIncrementalAuthTicket({ sub: 'u', appId: 'B' }, SECRET), SECRET);
    if (!payload) throw new Error('expected a verifiable ticket');

    expect(payload.profile).toBeUndefined();
    expect(openIncrementalAuthTicketProfile(payload, SECRET)).toBeUndefined();
  });

  it("refuses a profile sealed for another ticket's subject", () => {
    const victim = verifyIncrementalAuthTicket(
      signIncrementalAuthTicket({ sub: 'victim', appId: 'B', email: 'victim@example.com' }, SECRET),
      SECRET,
    );
    const attacker = verifyIncrementalAuthTicket(
      signIncrementalAuthTicket({ sub: 'attacker', appId: 'B', email: 'attacker@example.com' }, SECRET),
      SECRET,
    );
    if (!victim || !attacker) throw new Error('expected verifiable tickets');

    expect(openIncrementalAuthTicketProfile({ ...attacker, profile: victim.profile }, SECRET)).toBeUndefined();
    expect(openIncrementalAuthTicketProfile(victim, 'other-secret')).toBeUndefined();
  });
});
