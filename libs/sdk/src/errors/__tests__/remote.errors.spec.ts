import { ErrorCode, McpError } from '@frontmcp/protocol';

import {
  callFailureText,
  RemoteAuthError,
  RemoteConnectionError,
  RemotePromptGetError,
  RemoteResourceReadError,
  RemoteToolExecutionError,
} from '../remote.errors';

const messageOf = (error: Error) => new RemoteConnectionError('crm', 'http://crm.test/mcp', error).message;

describe('RemoteConnectionError', () => {
  it('names the address a remote has moved to by its host', () => {
    expect(messageOf(new Error('Redirect to https://crm.test:8443/v2/mcp not followed'))).toBe(
      'Failed to connect to remote MCP server "crm" at http://crm.test: Redirect to https://crm.test:8443 not followed',
    );
  });

  it.each([
    ['JSON-RPC', new McpError(ErrorCode.InvalidRequest, 'open https://accounts.test/connect?app=crm first')],
    ['HTTP', new Error('HTTP 403: {"jsonrpc":"2.0","error":{"message":"see https://docs.test/access#crm"}}')],
    ['sign-in', new RemoteAuthError('crm', 'the remote names the resource https://crm.test/v2/mcp')],
  ])('keeps the whole text of a %s answer', (_kind, error) => {
    expect(messageOf(error)).toContain(error.message);
  });
});

describe('the errors of a call to a remote', () => {
  it.each([
    ['tool', RemoteToolExecutionError],
    ['resource', RemoteResourceReadError],
    ['prompt', RemotePromptGetError],
  ])('names the address a remote has moved to by its host: %s', (_kind, CallError) => {
    const moved = new Error('Error POSTing to endpoint: Redirect to https://crm.test:8443/v2/mcp not followed');

    const failure = new CallError('crm', 'orders', moved);

    expect(callFailureText(moved)).toMatch(/Redirect to https:\/\/crm\.test:8443 not followed$/);
    expect(failure.message).not.toContain('/v2/');
    expect(failure.originalError).toBe(moved);
    expect(Object.keys(failure)).not.toContain('originalError');
  });

  it.each([
    ['Redirect to https://crm.test/v2/mcp not followed; use it', 'Redirect to https://crm.test not followed; use it'],
    ['HTTP 403: see https://docs.test/access#crm', 'HTTP 403: see https://docs.test/access#crm'],
  ])('reads %j as %j', (text, shown) => {
    expect(callFailureText(new Error(text))).toBe(shown);
  });

  it('keeps what the remote answered whole', () => {
    const answer = new McpError(ErrorCode.InvalidParams, 'Redirect to https://crm.test/v2/mcp not followed');
    const failure = new RemoteToolExecutionError('crm', 'orders', answer);

    expect(failure.message).toContain(answer.message);
    expect(Object.keys(failure)).toContain('originalError');
  });
});
