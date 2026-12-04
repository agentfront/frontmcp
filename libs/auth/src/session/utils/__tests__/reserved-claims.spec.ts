import { detectPrincipal } from '../principal';
import { reservePrincipalClaims } from '../reserved-claims';

const PERSON = 'person-1';

describe('reservePrincipalClaims', () => {
  it('drops the claims that tell a person from a machine by default, so a person stays a person (BC2-007)', () => {
    const kept = reservePrincipalClaims({
      gty: 'client_credentials',
      idtyp: 'app',
      client_id: PERSON,
      azp: PERSON,
      cid: PERSON,
      appid: PERSON,
      tenantId: 'acme',
    });

    expect(kept).toEqual({ tenantId: 'acme' });
    expect(detectPrincipal({ sub: PERSON, ...kept }).kind).toBe('person');
  });

  it('keeps claims FrontMCP does not read to tell a person from a machine', () => {
    expect(reservePrincipalClaims({ tenantId: 'acme', upstream_client_id: PERSON })).toEqual({
      tenantId: 'acme',
      upstream_client_id: PERSON,
    });
  });
});
