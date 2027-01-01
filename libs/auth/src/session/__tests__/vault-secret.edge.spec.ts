/** A blank VAULT_SECRET in a page with a `process` of its own, which `getEnv()` of the browser build leaves alone. */
import { vaultSecretFromEnv } from '../vault-secret';

jest.mock('@frontmcp/utils', () => ({ ...jest.requireActual('@frontmcp/utils'), getEnv: () => undefined }));

describe('vaultSecretFromEnv in a page with a process', () => {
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
