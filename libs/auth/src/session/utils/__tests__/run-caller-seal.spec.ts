import { SessionSecretRequiredError } from '../../../errors/auth-internal.errors';
import { openRunCaller, sealRunCaller } from '../run-caller-seal';
import { encryptJson, resetCachedKey, safeDecrypt } from '../session-crypto.utils';

const SECRET = 'run-caller-seal-spec-secret-0123456789';
const CALLER = { authInfo: { token: 'token-of-the-caller', user: { sub: 'nour' } } };

describe('sealRunCaller', () => {
  const secretBefore = process.env['MCP_SESSION_SECRET'];

  beforeEach(() => {
    process.env['MCP_SESSION_SECRET'] = SECRET;
    resetCachedKey();
  });

  afterEach(() => {
    if (secretBefore === undefined) delete process.env['MCP_SESSION_SECRET'];
    else process.env['MCP_SESSION_SECRET'] = secretBefore;
    resetCachedKey();
  });

  it('opens for the run it was sealed for', () => {
    expect(openRunCaller(sealRunCaller(CALLER, 'run-1'), 'run-1')).toEqual(CALLER);
  });

  it('shows nothing of the caller', () => {
    const sealed = sealRunCaller(CALLER, 'run-1');
    const bytes = Buffer.from(sealed, 'base64url').toString('latin1');
    expect(bytes).not.toContain('token-of-the-caller');
    expect(bytes).not.toContain('nour');
  });

  it('does not open for another run', () => {
    expect(openRunCaller(sealRunCaller(CALLER, 'run-1'), 'run-2')).toBeUndefined();
  });

  it('does not open once it was changed or cut', () => {
    const sealed = Buffer.from(sealRunCaller(CALLER, 'run-1'), 'base64url');
    const changed = Buffer.from(sealed);
    changed[sealed.length - 1] ^= 1;
    expect(openRunCaller(changed.toString('base64url'), 'run-1')).toBeUndefined();
    expect(openRunCaller(sealed.subarray(0, 20).toString('base64url'), 'run-1')).toBeUndefined();
    expect(openRunCaller('', 'run-1')).toBeUndefined();
  });

  it('does not open with another secret', () => {
    const sealed = sealRunCaller(CALLER, 'run-1');
    process.env['MCP_SESSION_SECRET'] = 'another-secret-for-the-same-spec-0123456';
    expect(openRunCaller(sealed, 'run-1')).toBeUndefined();
  });

  it('has a key of its own: a session id is no caller, and a caller is no session id', () => {
    const [iv, tag, data] = encryptJson(CALLER).split('.');
    const asCaller = Buffer.concat([iv, tag, data].map((part) => Buffer.from(part, 'base64url'))).toString('base64url');
    expect(openRunCaller(asCaller, '')).toBeUndefined();

    const bytes = Buffer.from(sealRunCaller(CALLER, ''), 'base64url');
    const asSessionId = [bytes.subarray(0, 12), bytes.subarray(12, 28), bytes.subarray(28)]
      .map((part) => part.toString('base64url'))
      .join('.');
    expect(safeDecrypt(asSessionId)).toBeNull();
  });

  it('needs MCP_SESSION_SECRET, also outside production', () => {
    const sealed = sealRunCaller(CALLER, 'run-1');
    delete process.env['MCP_SESSION_SECRET'];
    expect(() => sealRunCaller(CALLER, 'run-1')).toThrow(SessionSecretRequiredError);
    expect(() => openRunCaller(sealed, 'run-1')).toThrow('set MCP_SESSION_SECRET');
  });

  it('takes no secret of only spaces', () => {
    process.env['MCP_SESSION_SECRET'] = '   ';
    expect(() => sealRunCaller(CALLER, 'run-1')).toThrow('set MCP_SESSION_SECRET');
  });
});
