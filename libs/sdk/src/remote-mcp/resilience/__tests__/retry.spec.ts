import { McpError, SdkError, SdkErrorCode } from '@frontmcp/protocol';

import {
  RemoteAuthError,
  RemoteTimeoutError,
  RemoteToolExecutionError,
  RemoteToolNotFoundError,
} from '../../../errors';
import { McpStatelessError } from '../../../transport/mcp-20260728';
import {
  isConnectionError,
  isRemoteFailure,
  isTransientError,
  remoteHttpFailureOf,
  surelyDidNotRun,
  withRetry,
} from '../retry';

function httpError(status: number, retryAfterMs?: number): McpStatelessError {
  return new McpStatelessError(-32603, `HTTP ${status}: boom`, undefined, { status, retryAfterMs });
}

describe('isTransientError', () => {
  it.each([408, 425, 429, 500, 502, 503, 504])('retries HTTP %i', (status) => {
    expect(isTransientError(httpError(status))).toBe(true);
  });

  it.each([400, 401, 403, 404, 501, 505])('does not retry HTTP %i', (status) => {
    expect(isTransientError(httpError(status))).toBe(false);
  });

  it('reads the status of the error a remote error wraps, not the words of its message', () => {
    const wrapped = Object.assign(new Error('Remote tool "echo" on "up" failed: invoice 503 is closed'), {
      originalError: Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint: boom'), { code: 400 }),
    });
    expect(isTransientError(wrapped)).toBe(false);
    expect(isTransientError(new Error('Error POSTing to endpoint (HTTP 503): boom'))).toBe(true);
  });

  it('retries network failures and timeouts', () => {
    expect(isTransientError(new TypeError('fetch failed'))).toBe(true);
    expect(isTransientError(new Error('connect ECONNREFUSED 10.0.0.1:443'))).toBe(true);
    expect(isTransientError(new Error('tool failed'))).toBe(false);
  });
});

/** Errors of one call: the remote answered it, or it was not sent. Their texts read like a lost connection. */
const ABOUT_THE_CALL: Array<[string, Error]> = [
  ['a JSON-RPC error', new McpError(-32602, 'transport must be one of road, rail; a timeout needs a unit')],
  ['a JSON-RPC error of a 2026-07-28 remote', new McpStatelessError(-32602, 'transport must be road; no timeout')],
  ['a JSON-RPC error whose code reads like a status', new McpError(503, 'network must be a name (HTTP 503)')],
  ['an answer of another shape', new SdkError(SdkErrorCode.InvalidResult, 'transport is no result; timeout')],
  ['missing credentials', new RemoteAuthError('crm', 'no token for the network')],
  ['a tool the remote does not list', new RemoteToolNotFoundError('crm', 'network-transport')],
];
const NO_ANSWER: Array<[string, Error]> = [
  ['a network failure', new TypeError('fetch failed')],
  ['a timeout', new RemoteTimeoutError('crm', 'lookup', 50)],
  ['a request that timed out in the client', new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out')],
  ['a closed connection', new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed')],
];

describe('isRemoteFailure', () => {
  it.each([500, 501, 502, 503, 504])('is true for HTTP %i', (status) => {
    expect(isRemoteFailure(httpError(status))).toBe(true);
  });

  it.each([302, 400, 401, 403, 404, 408, 429])('is false for HTTP %i', (status) => {
    expect(isRemoteFailure(httpError(status))).toBe(false);
  });

  it.each(NO_ANSWER)('is true for %s, also inside a remote error', (_kind, error) => {
    expect(isRemoteFailure(error)).toBe(true);
    expect(isRemoteFailure(new RemoteToolExecutionError('crm', 'lookup', error))).toBe(true);
  });

  it.each(ABOUT_THE_CALL)('is false for %s, also inside a remote error', (_kind, error) => {
    expect(isRemoteFailure(error)).toBe(false);
    expect(isRemoteFailure(new RemoteToolExecutionError('crm', 'lookup', error))).toBe(false);
  });
});

describe('the words of an answer', () => {
  it.each(ABOUT_THE_CALL)('make no retry and no reconnect of %s', (_kind, error) => {
    expect(isTransientError(new RemoteToolExecutionError('crm', 'network-lookup', error))).toBe(false);
    expect(isConnectionError(error)).toBe(false);
  });

  it('make no reconnect of an HTTP error, while a closed connection does', () => {
    expect(isConnectionError(new McpStatelessError(-32603, 'connection lost', undefined, { status: 500 }))).toBe(false);
    expect(isConnectionError(new SdkError(SdkErrorCode.ConnectionClosed, 'Connection closed'))).toBe(true);
  });
});

describe('surelyDidNotRun', () => {
  const fetchFailure = (code: string) =>
    new RemoteToolExecutionError('crm', 'pay', new TypeError('fetch failed', { cause: { code } }));

  it.each([
    ['a refused connection', fetchFailure('ECONNREFUSED'), true],
    ['an unknown host', fetchFailure('ENOTFOUND'), true],
    ['HTTP 429', httpError(429), true],
    ['HTTP 503 with Retry-After', httpError(503, 0), true],
    ['HTTP 503 without it', httpError(503), false],
    ['HTTP 500 with Retry-After', httpError(500, 10), false],
    ['a connection that dropped', fetchFailure('ECONNRESET'), false],
    ['a closed socket', fetchFailure('UND_ERR_SOCKET'), false],
    ['a JSON-RPC error that quotes a code', new McpError(-32603, 'ECONNREFUSED'), false],
  ])('tells about %s', (_name, error, expected) => {
    expect(surelyDidNotRun(error)).toBe(expected);
  });
});

describe('withRetry', () => {
  it("waits the remote's Retry-After instead of the backoff, up to maxDelayMs", async () => {
    const delays: number[] = [];
    const operation = jest.fn().mockRejectedValueOnce(httpError(503, 20)).mockResolvedValue('ok');

    await expect(
      withRetry(operation, {
        initialDelayMs: 5000,
        maxDelayMs: 10_000,
        onRetry: (_attempt, _error, delayMs) => delays.push(delayMs),
      }),
    ).resolves.toBe('ok');
    expect(delays).toEqual([20]);
    expect(remoteHttpFailureOf(httpError(429, 999_999))).toEqual({ status: 429, retryAfterMs: 999_999 });
  });
});
