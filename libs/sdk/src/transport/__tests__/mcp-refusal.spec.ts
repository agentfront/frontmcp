/**
 * HTTP refusals on the MCP endpoint are one more path of the error contract (#1704): a JSON-RPC error envelope built
 * by `toMcpAnswer`, with `data.code`, the request's id (or `null`), the refusal's HTTP status and, on a 401, its
 * `WWW-Authenticate` challenge.
 */
import { GuardStorageUnavailableError } from '@frontmcp/guard';

import { FlowControl } from '../../common';
import {
  HttpMethodNotAllowedError,
  InternalMcpError,
  IpRejectedError,
  PublicMcpError,
  RateLimitError,
  SessionEndUnconfirmedError,
  SessionNotFoundError,
  SessionNotInitializedError,
  SessionOwnerUnreachableError,
  SessionSecretRequiredError,
  UnauthorizedError,
  UnsupportedMediaTypeError,
} from '../../errors';
import { MAX_REQUEST_ID_LENGTH, mcpFlowErrorOutput, mcpRefusal, requestIdOf, requestIdRefusalOf } from '../mcp-refusal';

function withNodeEnv<T>(value: string, run: () => T): T {
  const previous = process.env['NODE_ENV'];
  process.env['NODE_ENV'] = value;
  try {
    return run();
  } finally {
    process.env['NODE_ENV'] = previous;
  }
}

describe('requestIdRefusalOf', () => {
  const longest = 'i'.repeat(MAX_REQUEST_ID_LENGTH);

  it('refuses an id longer than the server takes, also in a list', () => {
    expect(requestIdRefusalOf({ id: `${longest}i` })).toMatchObject({ code: 'REQUEST_ID_TOO_LONG' });
    expect(requestIdRefusalOf([{ id: 1 }, { id: `${longest}i` }])).toMatchObject({ code: 'REQUEST_ID_TOO_LONG' });
    expect(requestIdOf({ id: `${longest}i` })).toBeNull();
  });

  it('refuses an id that is neither a text nor a number, also in a list', () => {
    for (const id of [{ text: 'a' }, ['a'], true]) {
      expect(requestIdRefusalOf({ id })).toMatchObject({ code: 'INVALID_REQUEST', statusCode: 400 });
      expect(requestIdRefusalOf([{ id: 1 }, { id }])).toMatchObject({ code: 'INVALID_REQUEST' });
    }
  });

  it('takes every other id, and a body of another shape', () => {
    for (const id of [longest, '', 0, Number.MAX_SAFE_INTEGER, null, undefined]) {
      expect(requestIdRefusalOf({ id })).toBeUndefined();
    }
    for (const body of [undefined, null, 'text', [null]]) expect(requestIdRefusalOf(body)).toBeUndefined();
    expect(requestIdOf({ id: longest })).toBe(longest);
  });
});

describe('requestIdOf', () => {
  it('reads a string or number id of a parsed request', () => {
    expect(requestIdOf({ jsonrpc: '2.0', id: 7, method: 'tools/list' })).toBe(7);
    expect(requestIdOf({ jsonrpc: '2.0', id: 'a-1', method: 'tools/list' })).toBe('a-1');
    expect(requestIdOf({ jsonrpc: '2.0', id: 0, method: 'tools/list' })).toBe(0);
  });

  it('is null without a body, for a batch, a notification or an id JSON-RPC does not allow', () => {
    expect(requestIdOf(undefined)).toBeNull();
    expect(requestIdOf('not json')).toBeNull();
    expect(requestIdOf([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).toBeNull();
    expect(requestIdOf({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    expect(requestIdOf({ jsonrpc: '2.0', id: { nested: true }, method: 'ping' })).toBeNull();
    expect(requestIdOf({ jsonrpc: '2.0', id: Number.NaN, method: 'ping' })).toBeNull();
  });
});

describe('mcpRefusal', () => {
  it.each([
    ['an unknown session', new SessionNotFoundError(), 404, -32600, 'SESSION_NOT_FOUND'],
    ['no session id', new SessionNotInitializedError(), 400, -32600, 'SESSION_NOT_INITIALIZED'],
    ['a body that is not JSON', new UnsupportedMediaTypeError(), 415, -32600, 'UNSUPPORTED_MEDIA_TYPE'],
    ['GET under 2026-07-28', new HttpMethodNotAllowedError(), 405, -32600, 'METHOD_NOT_ALLOWED'],
    ['an IP the filter rejects', new IpRejectedError(), 403, -32003, 'IP_REJECTED'],
    ['a missing token', new UnauthorizedError('Unauthorized', 'Bearer'), 401, -32001, 'UNAUTHORIZED'],
    ['the global rate limit', new RateLimitError(3), 429, -32603, 'RATE_LIMIT_EXCEEDED'],
    ['an unreachable owner', new SessionOwnerUnreachableError('n1', 5, 'x'), 503, -32603, 'SESSION_OWNER_UNREACHABLE'],
    [
      'an unconfirmed DELETE',
      new SessionEndUnconfirmedError('n1', 5, 'x', 'timed-out'),
      503,
      -32603,
      'SESSION_END_UNCONFIRMED',
    ],
  ])('answers %s at its status with a standard code and data.code', (_case, error, status, code, dataCode) => {
    const output = mcpRefusal(error, { id: 9 });

    expect(output).toMatchObject({
      kind: 'json',
      status,
      contentType: 'application/json; charset=utf-8',
      body: { jsonrpc: '2.0', id: 9, error: { code, data: { code: dataCode, errorId: error.errorId } } },
    });
    // Nothing in the range the 2026-07-28 revision reserves
    expect(code >= -32099 && code <= -32020).toBe(false);
  });

  it('carries when to retry in data.retryAfterMs', () => {
    expect(mcpRefusal(new RateLimitError(3)).body.error.data).toMatchObject({ retryAfterMs: 3000 });
    expect(mcpRefusal(new SessionOwnerUnreachableError('n1', 5, 'x')).body.error.data).toMatchObject({
      retryAfterMs: 5000,
    });
  });

  it('never sends a stack, which names installation paths, in development either', () => {
    const answer = mcpRefusal(new SessionNotFoundError(), { isDevelopment: true });
    const body = answer.body as { error: { data?: Record<string, unknown> } };

    expect(body.error.data).toMatchObject({ code: 'SESSION_NOT_FOUND' });
    expect(body.error.data).not.toHaveProperty('stack');
    expect(JSON.stringify(answer.body)).not.toContain(__dirname);
  });

  it('answers id null when none is given', () => {
    expect(mcpRefusal(new SessionNotFoundError()).body.id).toBeNull();
  });

  it('sends the WWW-Authenticate challenge of a 401, and the headers it is given', () => {
    const challenge = 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"';
    const output = mcpRefusal(new UnauthorizedError('Unauthorized', challenge), { headers: { 'Retry-After': '1' } });

    expect(output.headers).toEqual({ 'WWW-Authenticate': challenge, 'Retry-After': '1' });
  });

  it('keeps the status it is told to answer with', () => {
    expect(mcpRefusal(new SessionNotInitializedError(), { status: 200 }).status).toBe(200);
  });

  it('answers the code of a guard error under its own data.code', () => {
    const output = mcpRefusal(new GuardStorageUnavailableError('redis', 'ECONNREFUSED 10.0.0.5:6379'));

    expect(output.status).toBe(503);
    expect(output.body.error).toMatchObject({ code: -32603, data: { code: 'GUARD_STORAGE_UNAVAILABLE' } });
    expect(output.body.error.message).not.toContain('10.0.0.5');
  });

  it('masks an error that is not FrontMCP’s in production: 500, -32603, SERVER_ERROR, no stack', () => {
    const output = withNodeEnv('production', () => mcpRefusal(new Error('postgres://user:hunter2@db')));

    expect(output.status).toBe(500);
    expect(output.body.error).toMatchObject({ code: -32603, data: { code: 'SERVER_ERROR' } });
    expect(JSON.stringify(output.body)).not.toContain('hunter2');
    expect(output.body.error.data).not.toHaveProperty('stack');
  });

  it('logs the answered error once, with the errorId the client sees', () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const error = new InternalMcpError('store down');

    const output = mcpRefusal(error, { logger, logContext: { requestId: 'r-1' } });
    mcpRefusal(error, { logger });

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Internal error: store down',
      expect.objectContaining({ errorId: (output.body.error.data as { errorId: string }).errorId, requestId: 'r-1' }),
    );
  });
});

describe('mcpFlowErrorOutput', () => {
  const body = { jsonrpc: '2.0', id: 4, method: 'tools/list' };

  it('passes a response a stage made through, and nothing for next or handled', () => {
    const output = { kind: 'json', status: 200, body: { ok: true }, contentType: 'application/json' } as const;

    expect(mcpFlowErrorOutput(new FlowControl('respond', output), { body })).toBe(output);
    expect(mcpFlowErrorOutput(new FlowControl('next', null), { body })).toBeUndefined();
    expect(mcpFlowErrorOutput(new FlowControl('handled', null), { body })).toBeUndefined();
  });

  it('answers a PublicMcpError out of the flow as JSON-RPC at its status, not { error: message }', () => {
    const output = mcpFlowErrorOutput(new PublicMcpError('Too busy', 'BUSY', 409), { body });

    expect(output).toMatchObject({
      status: 409,
      body: { jsonrpc: '2.0', id: 4, error: { code: -32603, message: 'Too busy', data: { code: 'BUSY' } } },
    });
  });

  it('answers the error a stage failed with, and an abort as a masked internal error', () => {
    const failed = new FlowControl('fail', { error: 'x' });
    (failed as { originalError?: unknown }).originalError = new SessionNotFoundError();

    expect(mcpFlowErrorOutput(failed, { body })).toMatchObject({
      status: 404,
      body: { error: { code: -32600, data: { code: 'SESSION_NOT_FOUND' } } },
    });
    expect(mcpFlowErrorOutput(new FlowControl('abort', null), { body })).toMatchObject({
      status: 500,
      body: { id: 4, error: { code: -32603, data: { code: 'INTERNAL_ERROR' } } },
    });
  });

  it('keeps the server_misconfigured body of a deployment missing a secret (#546)', () => {
    const output = mcpFlowErrorOutput(new SessionSecretRequiredError('session ID encryption'), { body });

    expect(output).toMatchObject({
      status: 500,
      body: { error: 'server_misconfigured', code: 'SESSION_SECRET_REQUIRED' },
    });
  });
});
