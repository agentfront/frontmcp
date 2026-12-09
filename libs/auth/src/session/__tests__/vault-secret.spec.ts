import { vaultSecretFromEnv } from '../vault-secret';

describe('vaultSecretFromEnv', () => {
  const savedEnv = { VAULT_SECRET: process.env['VAULT_SECRET'], JWT_SECRET: process.env['JWT_SECRET'] };

  function setEnv(values: { VAULT_SECRET?: string; JWT_SECRET?: string }): void {
    for (const name of ['VAULT_SECRET', 'JWT_SECRET'] as const) {
      const value = values[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  afterEach(() => setEnv(savedEnv));

  it('takes VAULT_SECRET when it is set', () => {
    setEnv({ VAULT_SECRET: 'vault-value', JWT_SECRET: 'jwt-value' });

    expect(vaultSecretFromEnv()).toEqual({ secret: 'vault-value', blankVaultSecret: false });
  });

  it('takes JWT_SECRET when VAULT_SECRET is not set', () => {
    setEnv({ JWT_SECRET: 'jwt-value' });

    expect(vaultSecretFromEnv()).toEqual({ secret: 'jwt-value', blankVaultSecret: false });
  });

  it.each([
    ['empty', ''],
    ['blank', '  '],
  ])('skips an %s VAULT_SECRET and says so', (_label, value) => {
    setEnv({ VAULT_SECRET: value, JWT_SECRET: 'jwt-value' });

    expect(vaultSecretFromEnv()).toEqual({ secret: 'jwt-value', blankVaultSecret: true });
  });

  it('gives no secret when neither is set to a value', () => {
    setEnv({ VAULT_SECRET: '', JWT_SECRET: ' ' });

    expect(vaultSecretFromEnv()).toEqual({ secret: undefined, blankVaultSecret: true });
  });
});
