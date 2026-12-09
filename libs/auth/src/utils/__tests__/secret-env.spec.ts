import { secretFromEnv } from '../secret-env';

describe('secretFromEnv', () => {
  const NAME = 'FRONTMCP_SECRET_ENV_SPEC';

  afterEach(() => {
    delete process.env[NAME];
  });

  it('returns a secret that is set', () => {
    process.env[NAME] = 'a-secret';
    expect(secretFromEnv(NAME)).toBe('a-secret');
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['only whitespace', ' \t '],
  ])('returns undefined for a variable that is %s', (_case, value) => {
    if (value !== undefined) process.env[NAME] = value;
    expect(secretFromEnv(NAME)).toBeUndefined();
  });
});
