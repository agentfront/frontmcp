import { typedProfile, verifiedProfile } from '../sign-in-profile';

describe('typedProfile', () => {
  const submitted = { email: 'dana@example.com', name: 'Dana' };

  it('takes the email and name of the built-in form', () => {
    expect(typedProfile(undefined, submitted)).toEqual(submitted);
    expect(typedProfile({}, submitted)).toEqual(submitted);
  });

  it('takes the ones `login.fields` declares', () => {
    expect(typedProfile({ fields: { email: { type: 'email' } } }, submitted)).toEqual({ email: 'dana@example.com' });
    expect(typedProfile({ fields: { name: { type: 'text' } } }, submitted)).toEqual({ name: 'Dana' });
    expect(typedProfile({ fields: { apiKey: { type: 'password' } } }, submitted)).toEqual({});
  });

  it('takes from a `login.render` page the ones its fields declare', () => {
    const render = () => '<form></form>';
    expect(typedProfile({ render }, submitted)).toEqual({});
    expect(typedProfile({ render, fields: { email: { type: 'email' } } }, submitted)).toEqual({
      email: 'dana@example.com',
    });
  });

  it('takes the email of the provider picker, which has a field of its own for it', () => {
    const login = { fields: { apiKey: { type: 'password' as const } } };
    expect(typedProfile(login, submitted, { providerPicker: true })).toEqual({ email: 'dana@example.com' });
  });
});

describe('verifiedProfile', () => {
  it('takes the email and name of the verifier, and its other claims as they are', () => {
    const claims = { email: 'dana@example.com', name: 'Dana', plan: 'pro' };
    expect(verifiedProfile(claims, { email: 'other@example.com', name: 'Other' })).toEqual({
      email: 'dana@example.com',
      name: 'Dana',
      claims: { plan: 'pro' },
    });
  });

  it("keeps the verifier's own `email_verified` beside the email it states", () => {
    const claims = { email: 'dana@example.com', email_verified: false };
    expect(verifiedProfile(claims, {})).toEqual({ email: 'dana@example.com', claims: { email_verified: false } });
    expect(verifiedProfile({ ...claims, email_verified: true }, { email: 'typed@example.com' })).toEqual({
      email: 'dana@example.com',
      claims: { email_verified: true },
    });
  });

  it('marks a typed email that the verifier does not state', () => {
    const typed = { email: 'dana@example.com', name: 'Dana' };
    const marked = { ...typed, claims: { email_verified: false } };
    expect(verifiedProfile(undefined, typed)).toEqual(marked);
    expect(verifiedProfile({ email: null, email_verified: true }, typed)).toEqual(marked);
    expect(verifiedProfile({ email: '', plan: 'pro' }, typed)).toEqual({
      ...typed,
      claims: { plan: 'pro', email_verified: false },
    });
  });

  it('has neither for a sign-in that states and types none', () => {
    expect(verifiedProfile(undefined, {})).toEqual({});
    expect(verifiedProfile({ plan: 'pro' }, {})).toEqual({ claims: { plan: 'pro' } });
  });
});
