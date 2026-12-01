import { detectPrincipal } from '../principal';
import { reservePrincipalClaims } from '../reserved-claims';

// The notice is given once per process, so the reserved tests run first and see none.
const PERSON = 'person-1';
const MACHINE_LOOKING_CLAIMS = { gty: 'client_credentials', idtyp: 'app', client_id: PERSON, azp: PERSON };

describe('reservePrincipalClaims with reserved', () => {
  it('drops the claims that tell a person from a machine, so a person stays a person', () => {
    const warn = jest.fn();

    const kept = reservePrincipalClaims(
      { ...MACHINE_LOOKING_CLAIMS, cid: PERSON, appid: PERSON, tenantId: 'acme' },
      { reserved: true, warn },
    );

    expect(kept).toEqual({ tenantId: 'acme' });
    expect(detectPrincipal({ sub: PERSON, ...kept }).kind).toBe('person');
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('reservePrincipalClaims without reserved', () => {
  it('gives no notice for claims FrontMCP does not read to tell a person from a machine', () => {
    const warn = jest.fn();

    const kept = reservePrincipalClaims({ tenantId: 'acme' }, { reserved: false, warn });

    expect(kept).toEqual({ tenantId: 'acme' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the claims as before and names the ones returned in a notice given once per process', () => {
    const firstWarn = jest.fn();
    const laterWarn = jest.fn();

    const kept = reservePrincipalClaims(
      { gty: 'client_credentials', client_id: PERSON, tenantId: 'acme' },
      { reserved: false, warn: firstWarn },
    );
    reservePrincipalClaims(MACHINE_LOOKING_CLAIMS, { reserved: false, warn: firstWarn });
    reservePrincipalClaims({ idtyp: 'app' }, { reserved: false, warn: laterWarn });

    expect(kept).toEqual({ gty: 'client_credentials', client_id: PERSON, tenantId: 'acme' });
    expect(firstWarn.mock.calls).toEqual([
      [
        'auth.authenticate returned the claims "gty" and "client_id". ' +
          'FrontMCP reads gty and client_id to tell a person from a machine. ' +
          'From 2.0 it sets them itself and drops them from verifier claims. ' +
          'Set future: { reservedClaims: true } in @FrontMcp to do that now. ' +
          'See https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md' +
          '#bc2-007-frontmcp-alone-sets-the-claims-that-tell-a-person-from-a-machine',
      ],
    ]);
    expect(laterWarn).not.toHaveBeenCalled();
  });
});
