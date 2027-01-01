/** Secrets in the browser build: a page has no `process`, and Vercel's edge runtime, which gets that build, has one. */
import { getEnv } from '../browser-env';
import { secretFromEnv } from '../secret-env';

jest.mock('#env', () => jest.requireActual('../browser-env'));

const NAME = 'FRONTMCP_SECRET_ENV_SPEC';

describe('secretFromEnv in the browser build', () => {
  const realProcess = globalThis.process;

  function withProcess<T>(shim: unknown, read: () => T): T {
    globalThis.process = shim as NodeJS.Process;
    try {
      return read();
    } finally {
      globalThis.process = realProcess;
    }
  }

  it('finds a secret in a page with a process of its own, which getEnv() leaves alone', () => {
    const shim = { env: { [NAME]: ' a-secret ' } };

    expect(withProcess(shim, () => secretFromEnv(NAME))).toBe(' a-secret ');
    expect(withProcess(shim, () => getEnv(NAME))).toBeUndefined();
  });

  it.each([
    ['no process', undefined],
    ['a process without env', {}],
    ['the variable unset', { env: {} }],
    ['the variable empty', { env: { [NAME]: '' } }],
    ['the variable blank', { env: { [NAME]: ' \t ' } }],
    ['a value that is no text', { env: { [NAME]: true } }],
  ])('finds none with %s', (_case, shim) => {
    expect(withProcess(shim, () => secretFromEnv(NAME))).toBeUndefined();
  });
});
