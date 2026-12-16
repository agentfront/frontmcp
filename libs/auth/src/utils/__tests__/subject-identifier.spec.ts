import { issuerSubjectIdentifier, SUBJECT_ID_CLAIM, subjectIdIssuerOf } from '../subject-identifier';

const PARTNER = 'https://partner.example.com';

describe('the sub_id claim (RFC 9493)', () => {
  it('names the subject in the iss_sub format', () => {
    expect(SUBJECT_ID_CLAIM).toBe('sub_id');
    expect(issuerSubjectIdentifier(PARTNER, '1001')).toEqual({ format: 'iss_sub', iss: PARTNER, sub: '1001' });
  });

  it("reads the issuer it names for the token's own sub", () => {
    expect(subjectIdIssuerOf({ sub: '1001', sub_id: issuerSubjectIdentifier(PARTNER, '1001') })).toBe(PARTNER);
  });

  it('reads none for another subject, another format, an empty issuer or no claim', () => {
    expect(subjectIdIssuerOf({ sub: '1001', sub_id: issuerSubjectIdentifier(PARTNER, '2002') })).toBeUndefined();
    expect(subjectIdIssuerOf({ sub: '1001', sub_id: { format: 'opaque', id: '1001' } })).toBeUndefined();
    expect(subjectIdIssuerOf({ sub: '1001', sub_id: { format: 'iss_sub', iss: '', sub: '1001' } })).toBeUndefined();
    expect(subjectIdIssuerOf({ sub: '1001', sub_id: { format: 'iss_sub', iss: 7, sub: '1001' } })).toBeUndefined();
    expect(subjectIdIssuerOf({ sub: '1001', sub_id: 'https://partner.example.com' })).toBeUndefined();
    expect(subjectIdIssuerOf({ sub: '1001', sub_id: null })).toBeUndefined();
    expect(subjectIdIssuerOf({ sub: '1001' })).toBeUndefined();
  });
});
