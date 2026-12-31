/** The secret of what a server signs besides its tokens: a JWT_SECRET under 32 bytes is not used as a key for it. */
import { isJwtSecretPassedOver, signingSecretFromEnv } from '../signing-secret';

const LONG = 'j'.repeat(32);

describe('signingSecretFromEnv', () => {
  const NAMES = ['VAULT_SECRET', 'JWT_SECRET'] as const;
  const saved = NAMES.map((name) => [name, process.env[name]] as const);

  function setEnv(entries: ReadonlyArray<readonly [string, string | undefined]>): void {
    for (const [name, value] of entries) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  afterEach(() => setEnv(saved));

  it.each([
    ['VAULT_SECRET, whatever its length', 'vault', LONG, { secret: 'vault', source: 'VAULT_SECRET' }, false],
    ['VAULT_SECRET beside a short JWT_SECRET', 'vault', 'short', { secret: 'vault', source: 'VAULT_SECRET' }, false],
    ['a JWT_SECRET of 32 bytes', undefined, LONG, { secret: LONG, source: 'JWT_SECRET' }, false],
    [
      'a JWT_SECRET of 32 bytes in fewer characters',
      '',
      'é'.repeat(16),
      { secret: 'é'.repeat(16), source: 'JWT_SECRET' },
      false,
    ],
    ['none for a JWT_SECRET of 31 bytes', undefined, 'j'.repeat(31), undefined, true],
    ['none for a blank JWT_SECRET', undefined, ' '.repeat(40), undefined, false],
    ['none when neither is set', undefined, undefined, undefined, false],
  ])('takes %s', (_case, vault, jwt, taken, passedOver) => {
    setEnv([
      ['VAULT_SECRET', vault],
      ['JWT_SECRET', jwt],
    ]);

    expect(signingSecretFromEnv()).toEqual(taken);
    expect(isJwtSecretPassedOver()).toBe(passedOver);
  });
});
