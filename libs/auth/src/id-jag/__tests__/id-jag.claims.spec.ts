import { assertedClaimsOf, IdJagClaimError, type AssertedClaimsContext } from '../id-jag.claims';

const IDP = 'https://acme.idp.example';
const SAML_IDP = 'https://saml.acme.example/entity';
const OWN = 'https://chat.example.com';
const NOW = 1_800_000_000;

const read = (claims: Record<string, unknown>, context: Partial<AssertedClaimsContext> = {}) =>
  assertedClaimsOf({ sub: 'U1', ...claims }, { provider: IDP, ownIssuer: OWN, nowSeconds: NOW, ...context });

/** What is said of a claim that is refused. */
function problemOf(claims: Record<string, unknown>, context: Partial<AssertedClaimsContext> = {}): string | undefined {
  try {
    read(claims, context);
    return undefined;
  } catch (error) {
    if (error instanceof IdJagClaimError) return error.message;
    throw error;
  }
}

describe('the claims of an ID-JAG', () => {
  it('are read as they are, and nothing is made up for one that is missing', () => {
    expect(read({})).toEqual({ signIn: {} });
    expect(read({ acr: 'urn:acme:gold', amr: ['mfa', 'hwk'], auth_time: NOW - 60, aud_sub: 'user-7' })).toEqual({
      signIn: { acr: 'urn:acme:gold', amr: ['mfa', 'hwk'], auth_time: NOW - 60 },
      audSub: 'user-7',
    });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a subject of 256 characters', { sub: 'x'.repeat(256) }, "'sub' is longer than 255"],
    ['a subject with a line break', { sub: 'U1\nU2' }, "'sub' is empty or has control characters"],
    ['an email that is a list', { email: ['dana@acme.example'] }, "'email' is not a string"],
    ['an email of 321 characters', { email: 'x'.repeat(321) }, "'email' is longer than 320"],
    ['a name that is an object', { name: { first: 'Dana' } }, "'name' is not a string"],
    ['a name of 257 characters', { name: 'x'.repeat(257) }, "'name' is longer than 256"],
    ['scopes that are a list', { scope: ['read'] }, "'scope' is not a string"],
    ['scopes of 4097 characters', { scope: 'x'.repeat(4097) }, "'scope' is longer than 4096"],
    ['an acr that is a number', { acr: 2 }, "'acr' is not a string"],
    ['an empty acr', { acr: '' }, "'acr' is empty"],
    ['an acr of 257 characters', { acr: 'x'.repeat(257) }, "'acr' is longer than 256"],
    ['an amr that is one text', { amr: 'mfa' }, "'amr' is not a list"],
    ['an amr with a number', { amr: ['mfa', 1] }, "'amr' is not a list"],
    ['an amr with an empty name', { amr: [''] }, "'amr' is not a list"],
    ['17 methods in amr', { amr: Array.from({ length: 17 }, () => 'pwd') }, "'amr' is not a list of at most 16"],
    ['a method of 129 characters', { amr: ['x'.repeat(129)] }, "'amr' is not a list"],
    ['an auth_time as text', { auth_time: String(NOW) }, "'auth_time' is not a time"],
    ['an auth_time before 1970', { auth_time: -1 }, "'auth_time' is not a time"],
    ['an auth_time in the future', { auth_time: NOW + 31 }, "'auth_time' is in the future"],
    ['an aud_sub that is a number', { aud_sub: 7 }, "'aud_sub' is not a string"],
    ['an empty aud_sub', { aud_sub: '' }, "'aud_sub' is empty"],
  ])('refuse %s', (_case, claims, problem) => {
    expect(problemOf(claims)).toContain(problem);
  });

  it('refuse null, which is no value of any of them', () => {
    const names = ['email', 'name', 'scope', 'acr', 'amr', 'auth_time', 'aud_sub', 'act', 'authorization_details'];
    for (const name of names) expect(problemOf({ [name]: null })).toContain(`'${name}'`);
  });

  it('take an auth_time within the clock tolerance, and an empty amr', () => {
    expect(read({ auth_time: NOW + 30, amr: [] }).signIn).toEqual({ auth_time: NOW + 30, amr: [] });
  });

  it('refuse authorization_details, and count an empty list as none', () => {
    expect(read({ authorization_details: [] })).toEqual({ signIn: {} });
    for (const details of [[{ type: 'chat_read' }], { type: 'chat_read' }, 'chat_read']) {
      expect(problemOf({ authorization_details: details })).toBe("'authorization_details' are not supported");
    }
  });
});

describe('the actor of an ID-JAG', () => {
  it('has its subject and issuer and no other member, and is the provider’s without an issuer', () => {
    const act = { sub: 'agent-1', iss: 'https://agents.example', email: 'a@agents.example', act: { sub: 'agent-0' } };

    expect(read({ act }).actor).toEqual({
      sub: 'agent-1',
      iss: 'https://agents.example',
      act: { sub: 'agent-0', iss: IDP },
    });
  });

  it('names the actors before it up to four in all', () => {
    const chainOf = (length: number): Record<string, unknown> =>
      length === 1 ? { sub: 'agent-1' } : { sub: `agent-${length}`, act: chainOf(length - 1) };

    expect(read({ act: chainOf(4) }).actor).toMatchObject({ act: { act: { act: { sub: 'agent-1' } } } });
    expect(problemOf({ act: chainOf(5) })).toBe("'act' names more than 4 actors");
  });

  it.each<[string, unknown, string]>([
    ['a text', 'agent-1', "'act' is not an object"],
    ['a list', [{ sub: 'agent-1' }], "'act' is not an object"],
    ['no subject', { iss: 'https://agents.example' }, "'act' has no 'sub'"],
    ['an empty subject', { sub: '' }, "'sub' is empty"],
    ['an issuer that is no text', { sub: 'agent-1', iss: 7 }, "'iss' is not a string"],
    ['this server as its issuer', { sub: 'agent-1', iss: `${OWN}/` }, "'act' names an actor of this server"],
    ['an actor before it without a subject', { sub: 'agent-1', act: {} }, "'act' has no 'sub'"],
  ])('is refused when it is or has %s', (_case, act, problem) => {
    expect(problemOf({ act })).toContain(problem);
  });
});

describe('the SAML subject of an ID-JAG', () => {
  const context = { samlIssuer: SAML_IDP };
  const nameId = { format: 'saml-nameid', issuer: SAML_IDP, nameid: 'dana@acme.example' };

  it('has every qualifier of the NameID, under the names of the option', () => {
    const qualified = {
      ...nameId,
      nameid_format: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
      name_qualifier: SAML_IDP,
      sp_name_qualifier: 'https://chat.example.com/saml',
      sp_provided_id: 'user-7',
    };

    expect(read({ sub_id: nameId }, context).samlSubject).toEqual({ issuer: SAML_IDP, nameId: 'dana@acme.example' });
    expect(read({ sub_id: qualified }, context).samlSubject).toEqual({
      issuer: SAML_IDP,
      nameId: 'dana@acme.example',
      nameIdFormat: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
      nameQualifier: SAML_IDP,
      spNameQualifier: 'https://chat.example.com/saml',
      spProvidedId: 'user-7',
    });
  });

  it.each<[string, unknown, string]>([
    ['is missing', undefined, "'sub_id' is not an object"],
    ['is a list', [nameId], "'sub_id' is not an object"],
    ['has another format', { ...nameId, format: 'iss_sub' }, 'not of the format saml-nameid'],
    ['has no format', { ...nameId, format: undefined }, 'not of the format saml-nameid'],
    ['names another issuer', { ...nameId, issuer: `${SAML_IDP}/` }, 'names another issuer'],
    ['names no issuer', { format: 'saml-nameid', nameid: 'dana' }, 'names another issuer'],
    ['has no nameid', { format: 'saml-nameid', issuer: SAML_IDP }, "has no 'nameid'"],
    ['has an empty nameid', { ...nameId, nameid: '' }, "has no 'nameid'"],
    ['has a qualifier that is no text', { ...nameId, sp_name_qualifier: null }, "'sp_name_qualifier' is not a string"],
    ['has a nameid of 1025 characters', { ...nameId, nameid: 'x'.repeat(1025) }, "'nameid' is longer than 1024"],
    ['has a member the format does not define', { ...nameId, tenant: 'acme' }, 'the SAML NameID format does not'],
  ])('is refused when it %s', (_case, subId, problem) => {
    expect(problemOf({ sub_id: subId }, context)).toContain(problem);
  });

  it('is not read without samlIssuer, whatever sub_id says', () => {
    for (const subId of [nameId, { ...nameId, format: 'iss_sub' }, 'dana', 7]) {
      expect(read({ sub_id: subId })).toEqual({ signIn: {} });
    }
  });
});
