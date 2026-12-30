import { logCredentialError } from '../credential-error-log';

function logged(error: unknown) {
  const warn = jest.fn();
  logCredentialError({ warn } as never, 'Failed to load credential "crm"', error);
  return warn.mock.calls[0];
}

describe('logCredentialError', () => {
  it('logs the name, the code, the status and the message, and nothing else the error holds', () => {
    const error = Object.assign(new Error('invalid_grant'), {
      code: 'ERR_BAD_REQUEST',
      status: 400,
      config: { headers: { authorization: 'Bearer upstream-token' } },
    });

    expect(logged(error)).toEqual([
      'Failed to load credential "crm"',
      { name: 'Error', code: 'ERR_BAD_REQUEST', status: 400, message: 'invalid_grant' },
    ]);
  });

  it.each([
    'Authorization: Bearer abcdefgh12345678 was refused',
    'request to https://crm:abcdefgh12345678@crm.example.com failed',
    'POST /token?client_secret=abcdefgh12345678&grant_type=refresh_token failed',
    '{"refresh_token": "abcdefgh12345678"} is unknown',
  ])('leaves the credential out of "%s"', (message) => {
    const [, details] = logged(new Error(message));

    expect(details.message).toContain('[REDACTED]');
    expect(details.message).not.toContain('abcdefgh12345678');
  });

  it('logs the start of a long message, and something thrown that is no error', () => {
    expect(logged(new Error('x'.repeat(5000)))[1].message).toHaveLength(500);
    expect(logged('refused')[1]).toEqual({ name: 'string', message: 'refused' });
    expect(logged(undefined)[1]).toEqual({ name: 'undefined', message: 'undefined' });
  });
});
