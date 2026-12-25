import { AuthorityDeniedError } from '@frontmcp/auth';
import { frameworkMcpError, McpError } from '@frontmcp/protocol';

import { FlowControl } from '../../../common';
import {
  EntryUnavailableError,
  InputRequiredSignal,
  InternalMcpError,
  PublicMcpError,
  refused,
  ResourceNotFoundError,
  UnauthorizedError,
} from '../../../errors';
import { answerClientOf, answerContextOf, protocolErrorOf } from '../mcp-error.utils';

function thrownFlowControl(raise: () => never): FlowControl {
  try {
    raise();
  } catch (error) {
    return error as FlowControl;
  }
}

function protocolError(error: unknown, method = 'resources/read', protocolVersion?: string): McpError {
  return protocolErrorOf(error, { method, ...(protocolVersion ? { protocolVersion } : {}) }) as McpError;
}

describe('answerContextOf', () => {
  it('reads the protocol revision the 2026-07-28 dispatcher puts on the handler context', () => {
    expect(answerContextOf('prompts/get', { protocolVersion: '2026-07-28' })).toEqual({
      method: 'prompts/get',
      protocolVersion: '2026-07-28',
    });
    expect(answerContextOf('prompts/get', {})).toEqual({ method: 'prompts/get' });
  });
});

describe('protocolErrorOf', () => {
  const originalNodeEnv = process.env['NODE_ENV'];

  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env['NODE_ENV'];
    else process.env['NODE_ENV'] = originalNodeEnv;
  });

  it('keeps the code, message and data of a protocol error FrontMCP built', () => {
    const error = protocolError(frameworkMcpError(-32601, 'Method not found', { method: 'x' }));

    expect(error.code).toBe(-32601);
    expect(error.message).toBe('MCP error -32601: Method not found');
    expect(error.data).toEqual({ method: 'x' });
  });

  it('answers a raw protocol McpError from a hook as an internal error, and marks the error it builds', () => {
    const error = protocolErrorOf(new McpError(-32602, 'secret detail', { token: 'abc' }), {
      method: 'resources/read',
      isDevelopment: false,
    }) as McpError;

    expect(error.code).toBe(-32603);
    expect(error.message).not.toContain('secret detail');
    expect(error.data).not.toHaveProperty('token');
    expect(protocolErrorOf(error, { method: 'resources/read' })).toMatchObject({ code: -32603, data: error.data });
  });

  it('answers a missing resource -32002 on a 2025-era session and -32602 on 2026-07-28', () => {
    const notFound = new ResourceNotFoundError('orders://1');

    expect(protocolError(notFound).code).toBe(-32002);
    expect(protocolError(notFound, 'resources/read', '2026-07-28').code).toBe(-32602);
    expect(protocolError(notFound).data).toMatchObject({
      code: 'RESOURCE_NOT_FOUND',
      uri: 'orders://1',
      errorId: notFound.errorId,
      timestamp: expect.any(String),
    });
  });

  it('answers an authorities refusal -32003 with data.code and no denial (#1751)', () => {
    const denied = new AuthorityDeniedError({ entryType: 'Tool', entryName: 'delete_user', deniedBy: 'roles' });

    const error = protocolError(denied);

    expect(error.code).toBe(-32003);
    expect(error.message).toContain('Access denied to Tool "delete_user"');
    expect(error.message).not.toContain('roles');
    expect(error.data).toMatchObject({ code: 'AUTHORITY_DENIED', errorId: expect.any(String) });
    expect(error.data).not.toHaveProperty('deniedBy');
  });

  it('answers a public error with its message and a code from its status', () => {
    const invalid = protocolError(new PublicMcpError('Text is too long', 'TOO_LONG', 400));

    expect(invalid.code).toBe(-32602);
    expect(invalid.message).toContain('Text is too long');
    expect(invalid.data).toMatchObject({ code: 'TOO_LONG' });
    expect(protocolError(new UnauthorizedError()).code).toBe(-32001);
  });

  it('answers the error passed to this.fail()', () => {
    const failure = thrownFlowControl(() => FlowControl.fail(new PublicMcpError('Order is archived')));

    expect(protocolError(failure).message).toContain('Order is archived');
  });

  it('answers an early exit that is not a failure as an internal error', () => {
    process.env['NODE_ENV'] = 'production';

    const error = protocolError(thrownFlowControl(() => FlowControl.abort('stopped')));

    expect(error.code).toBe(-32603);
    expect(error.message).not.toContain('stopped');
  });

  it('masks an internal message in production on a list method, and keeps the error id', () => {
    process.env['NODE_ENV'] = 'production';
    const internal = new InternalMcpError('connect ECONNREFUSED 10.0.3.7:5432');

    const error = protocolError(internal, 'tools/list');

    expect(error.code).toBe(-32603);
    expect(error.message).not.toContain('ECONNREFUSED');
    expect(error.message).toContain(internal.errorId);
    expect(error.data).toMatchObject({ code: 'INTERNAL_ERROR', errorId: internal.errorId });
    expect(error.data).not.toHaveProperty('stack');
  });

  it('keeps an internal message outside production', () => {
    process.env['NODE_ENV'] = 'development';

    expect(protocolError(new Error('connect ECONNREFUSED'), 'completion/complete').message).toContain('ECONNREFUSED');
  });

  it('returns a request for client input as it is, for the 2026-07-28 dispatcher', () => {
    const signal = new InputRequiredSignal({ ask: { method: 'elicitation/create', params: {} } } as never, 'state');

    expect(
      protocolErrorOf(
        thrownFlowControl(() => FlowControl.fail(signal)),
        { method: 'prompts/get' },
      ),
    ).toBe(signal);
  });

  it('logs the answered error once, with the error id the client sees', () => {
    const logger = { error: jest.fn(), warn: jest.fn() };
    const internal = new InternalMcpError('db down');

    const first = protocolErrorOf(internal, { method: 'tools/list', logger }) as McpError;
    protocolErrorOf(internal, { method: 'tools/list', logger });

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Internal error: db down',
      expect.objectContaining({ errorId: internal.errorId, method: 'tools/list' }),
    );
    expect(first.data).toMatchObject({ errorId: internal.errorId });
  });
});

describe('protocolErrorOf remedies', () => {
  const remedy = { say: 'Turn on Reviews in Settings', tool: 'settings_set' };

  it('sends a public error remedy as data.remedy', () => {
    const error = protocolError(refused('Reviews are off', { code: 'FEATURE_OFF', remedy }));

    expect(error.code).toBe(-32003);
    expect(error.data).toEqual({
      errorId: expect.any(String),
      code: 'FEATURE_OFF',
      timestamp: expect.any(String),
      remedy,
      ...(process.env['NODE_ENV'] === 'production' ? {} : { stack: expect.any(String) }),
    });
  });

  it('adds the remedy to the data an error declares', () => {
    const unavailable = new EntryUnavailableError('Prompt', 'brief', { env: ['production'] }, undefined, ['env']);

    expect(protocolError(unavailable).data).toMatchObject({
      entry: 'brief',
      missingAxes: ['env'],
      remedy: { say: 'Run the server where env is production to use this prompt.' },
    });
  });

  it('sends no remedy key for an error without one', () => {
    expect(protocolError(new PublicMcpError('Text is too long')).data).not.toHaveProperty('remedy');
  });
});

describe('answerClientOf', () => {
  const sessions = (capabilities: Record<string, unknown> | undefined, elicitationEnabled = true) => ({
    getClientCapabilities: () => capabilities,
    elicitationEnabled,
  });

  it("reads a 2025-era session's declared URL-mode elicitation", () => {
    const ctx = { authInfo: { sessionId: 's1' } };

    expect(answerClientOf(ctx, sessions({ elicitation: { url: {} } }))).toEqual({ urlElicitation: true });
    expect(answerClientOf(ctx, sessions({ elicitation: { form: {} } }))).toEqual({ urlElicitation: false });
    expect(answerClientOf(ctx, sessions(undefined))).toEqual({ urlElicitation: false });
  });

  it('asks for the client the request came from, which may not be the one that has the session', () => {
    const getClientCapabilities = jest.fn(() => ({ elicitation: { url: {} } }));
    const authInfo = { sessionId: 's1' };

    answerClientOf({ authInfo }, { getClientCapabilities, elicitationEnabled: true });

    expect(getClientCapabilities).toHaveBeenCalledWith('s1', authInfo);
  });

  it('knows nothing without a session or a place to read it from', () => {
    expect(answerClientOf({}, sessions({ elicitation: { url: {} } }))).toBeUndefined();
    expect(answerClientOf({ authInfo: { sessionId: 's1' } })).toBeUndefined();
  });

  it("reads the 2026-07-28 request's capabilities from the MRTR exchange on ctx, which also asks for input", () => {
    const mrtrExchange = { supportsElicitation: (mode: string) => mode === 'url', resolveElicitation: jest.fn() };

    expect(answerClientOf({ mrtrExchange }, sessions(undefined))).toEqual({
      urlElicitation: true,
      inputExchange: mrtrExchange,
    });
    expect(
      answerContextOf('tools/call', { mrtrExchange, protocolVersion: '2026-07-28' }, { sessions: sessions(undefined) })
        .client,
    ).toEqual({ urlElicitation: true, inputExchange: mrtrExchange });
  });

  it('knows nothing when the server does not enable elicitation, whatever the client declared', () => {
    const mrtrExchange = { supportsElicitation: () => true, resolveElicitation: jest.fn() };
    const disabled = sessions({ elicitation: { url: {} } }, false);

    expect(answerClientOf({ authInfo: { sessionId: 's1' } }, disabled)).toBeUndefined();
    expect(answerClientOf({ mrtrExchange }, disabled)).toBeUndefined();
    expect(answerClientOf({ mrtrExchange })).toBeUndefined();
  });
});
