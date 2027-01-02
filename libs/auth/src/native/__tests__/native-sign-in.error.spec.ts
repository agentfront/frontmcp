import { NativeSignInError } from '../native-sign-in.error';

describe('NativeSignInError', () => {
  it('has the code and the message it is given', () => {
    const error = new NativeSignInError('access_denied', 'access_denied: L\u2019acc\u00e8s est refus\u00e9');

    expect(error).toMatchObject({ name: 'NativeSignInError', code: 'access_denied' });
    expect(error.message).toBe('access_denied: L\u2019acc\u00e8s est refus\u00e9');
  });

  it('writes characters that do not show as escapes', () => {
    const error = new NativeSignInError('denied\u0007', 'one\ntwo \u001b[1mbold\u202e');

    expect(error.code).toBe('denied\\u0007');
    expect(error.message).toBe('one\\ntwo \\u001b[1mbold\\u202e');
  });

  it('cuts a long code and a long message', () => {
    const error = new NativeSignInError('c'.repeat(101), 'm'.repeat(1_001));

    expect(error.code).toBe(`${'c'.repeat(100)}\u2026`);
    expect(error.message).toBe(`${'m'.repeat(1_000)}\u2026`);
  });
});
