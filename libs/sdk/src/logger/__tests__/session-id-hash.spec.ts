// The short hash a log shows in place of the id of a session, or of the id or the code of a sign-in.
import { sessionIdHash, signInIdHash } from '../session-id-hash';

describe.each([
  ['sessionIdHash', sessionIdHash],
  ['signInIdHash', signInIdHash],
])('%s', (_name, hashOf) => {
  const id = '3f93bc54-323c-4ca8-af7b-f8cfc8f49639';

  it('is the same for one id and another for the next', () => {
    expect(hashOf(id)).toBe(hashOf(id));
    expect(hashOf(id)).not.toBe(hashOf('755d0638-a4b5-4c83-91c6-90bb49a15612'));
  });

  it('has twelve hex characters, none of them taken from the id', () => {
    expect(hashOf(id)).toMatch(/^[0-9a-f]{12}$/);
    expect(id.replaceAll('-', '')).not.toContain(hashOf(id));
  });
});
