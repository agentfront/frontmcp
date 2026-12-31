/** A blank VAULT_SECRET on an edge runtime, which has a process.env that `getEnv()` of its build leaves alone. */
import { vaultSecretFromEnv } from '../vault-secret';

jest.mock('@frontmcp/utils', () => ({ ...jest.requireActual('@frontmcp/utils'), getEnv: () => undefined }));

describe('vaultSecretFromEnv on an edge runtime', () => {
  const saved = process.env['VAULT_SECRET'];

  afterEach(() => {
    if (saved === undefined) delete process.env['VAULT_SECRET'];
    else process.env['VAULT_SECRET'] = saved;
  });

  it.each([
    ['empty', '', true],
    ['blank', ' ', true],
    ['set', 'vault-value', false],
  ])('tells whether VAULT_SECRET is %s', (_label, value, blankVaultSecret) => {
    process.env['VAULT_SECRET'] = value;

    expect(vaultSecretFromEnv()).toMatchObject({ blankVaultSecret });
  });
});
