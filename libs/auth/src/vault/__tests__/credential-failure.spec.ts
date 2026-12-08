/**
 * Errors a credential factory, refresh or source throws (#1675): logged as `{ name, code, status }` above debug level,
 * their message only at debug with credential values redacted, and replaced with a fixed public error.
 */
import type { AuthLogger } from '../../common/auth-logger.interface';
import { CredentialProviderFailedError } from '../../errors/auth-internal.errors';
import type { Credential } from '../../session';
import { credentialFailureOf, credentialFailureSummaryOf, logCredentialError } from '../credential-failure';

const SECRET = 'sk-placeholder-factory-secret';

function recordingLogger() {
  const lines: Array<{ level: string; args: unknown[] }> = [];
  const record =
    (level: string) =>
    (...args: unknown[]) =>
      void lines.push({ level, args });
  const logger: AuthLogger = {
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
  };
  return { logger, lines };
}

function upstreamError(): Error {
  return Object.assign(new Error(`upstream refused api_key=${SECRET}`), { code: 'E_UPSTREAM', status: 401 });
}

describe('credentialFailureSummaryOf', () => {
  it('keeps the name, code and status of an error, never its message', () => {
    expect(credentialFailureSummaryOf(upstreamError())).toEqual({ name: 'Error', code: 'E_UPSTREAM', status: 401 });
  });

  it('reads the status of an HTTP client error and leaves out a code that is not an identifier', () => {
    const error = Object.assign(new TypeError('x'), { code: `bad ${SECRET}`, response: { status: 503 } });

    expect(credentialFailureSummaryOf(error)).toEqual({ name: 'TypeError', status: 503 });
  });

  it('leaves out a name or code that holds a value of the credentials given', () => {
    const credential: Credential = { type: 'api_key', key: 'sk_live_example_123456', headerName: 'X-Key' };
    const error = Object.assign(new Error('x'), { name: 'sk_live_example_123456', code: 'sk_live_example_123456' });

    expect(credentialFailureSummaryOf(error, [credential])).toEqual({ name: 'Error' });
  });

  it('names what was thrown when it is not an error', () => {
    expect(credentialFailureSummaryOf(SECRET)).toEqual({ name: 'string' });
  });
});

describe('logCredentialError', () => {
  it('logs the summary at warn and the redacted message only at debug', () => {
    const { logger, lines } = recordingLogger();
    const credential: Credential = { type: 'bearer', token: SECRET };

    logCredentialError(logger, 'Failed to refresh "crm"', new TypeError(`upstream refused ${SECRET}`), [credential]);

    expect(lines).toEqual([
      { level: 'warn', args: ['Failed to refresh "crm"', { name: 'TypeError' }] },
      { level: 'debug', args: ['Failed to refresh "crm": upstream refused [REDACTED]'] },
    ]);
  });

  it('keeps a credential value given out of the warn summary', () => {
    const { logger, lines } = recordingLogger();
    const credential: Credential = { type: 'api_key', key: 'sk_live_example_123456', headerName: 'X-Key' };

    logCredentialError(logger, 'Failed', Object.assign(new Error('x'), { code: 'sk_live_example_123456' }), [
      credential,
    ]);

    expect(JSON.stringify(lines)).not.toContain('sk_live_example_123456');
  });

  it('keeps a message on one line', () => {
    const { logger, lines } = recordingLogger();

    logCredentialError(logger, 'Failed', new Error('one\nINFO forged line'));

    expect(lines[1].args[0]).toBe('Failed: one\\nINFO forged line');
  });
});

describe('credentialFailureOf', () => {
  it('replaces the error with a public one whose message is fixed, and logs it once', () => {
    const { logger, lines } = recordingLogger();

    const failure = credentialFailureOf(upstreamError(), 'crm', 'factory', logger);

    expect(failure).toBeInstanceOf(CredentialProviderFailedError);
    expect(failure.code).toBe('CREDENTIAL_PROVIDER_FAILED');
    expect(failure.isPublic).toBe(true);
    expect(failure.statusCode).toBe(502);
    expect(failure.message).toBe('The credential of auth provider "crm" could not be loaded');
    expect(failure.getPublicMessage()).toBe(`${failure.message} (error ID: ${failure.errorId})`);
    expect(failure.failure).toEqual({ name: 'Error', code: 'E_UPSTREAM', status: 401 });
    expect(JSON.stringify({ ...failure, stack: failure.stack })).not.toContain(SECRET);
    expect(lines.map(({ level }) => level)).toEqual(['warn', 'debug']);
    expect(lines[0].args[0]).toBe(`${failure.message} [${failure.errorId}]`);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });

  it('keeps a code holding the existing credential out of the error and the logs', () => {
    const { logger, lines } = recordingLogger();
    const credential: Credential = { type: 'api_key', key: 'sk_live_example_123456', headerName: 'X-Key' };
    const error = Object.assign(new Error('x'), { code: 'sk_live_example_123456', status: 401 });

    const failure = credentialFailureOf(error, 'crm', 'refresh', logger, [credential]);

    expect(failure.failure).toEqual({ name: 'Error', status: 401 });
    expect(JSON.stringify(lines)).not.toContain('sk_live_example_123456');
  });

  it('names the refresh and the source in their messages', () => {
    expect(credentialFailureOf(new Error('x'), 'crm', 'refresh', undefined).message).toBe(
      'The credential of auth provider "crm" could not be refreshed',
    );
    expect(credentialFailureOf(new Error('x'), 'crm', 'source', undefined).message).toBe(
      'authProvidersVault.source failed on the credential of auth provider "crm"',
    );
  });

  it('returns an error it already replaced as it is, without logging it again', () => {
    const { logger, lines } = recordingLogger();
    const first = credentialFailureOf(upstreamError(), 'crm', 'factory', logger);

    expect(credentialFailureOf(first, 'crm', 'refresh', logger)).toBe(first);
    expect(lines).toHaveLength(2);
  });
});
