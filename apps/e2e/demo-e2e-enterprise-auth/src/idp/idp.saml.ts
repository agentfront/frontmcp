/** What a SAML assertion of the provider says. */
export interface SamlSubject {
  id: string;
  issuer: string;
  nameId: string;
  audience: string;
  issuedAt: Date;
  expiresAt: Date;
}

/** The assertion as draft 4.5 shows it, base64url-encoded as a `subject_token` of type `saml2` is (RFC 8693, section 3). */
export function samlAssertion({ id, issuer, nameId, audience, issuedAt, expiresAt }: SamlSubject): string {
  const from = issuedAt.toISOString();
  const until = expiresAt.toISOString();
  const xml = [
    `<saml2:Assertion xmlns:saml2="urn:oasis:names:tc:SAML:2.0:assertion" ID="${id}" IssueInstant="${from}" Version="2.0">`,
    `<saml2:Issuer>${escapeXml(issuer)}</saml2:Issuer>`,
    `<saml2:Subject><saml2:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${escapeXml(nameId)}</saml2:NameID></saml2:Subject>`,
    `<saml2:Conditions NotBefore="${from}" NotOnOrAfter="${until}"><saml2:AudienceRestriction>`,
    `<saml2:Audience>${escapeXml(audience)}</saml2:Audience></saml2:AudienceRestriction></saml2:Conditions>`,
    `<saml2:AuthnStatement AuthnInstant="${from}"/>`,
    '</saml2:Assertion>',
  ].join('');
  return Buffer.from(xml).toString('base64url');
}

function escapeXml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
