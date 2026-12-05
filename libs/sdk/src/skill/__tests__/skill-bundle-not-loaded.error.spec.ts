import { McpError } from '@frontmcp/protocol';

import { MCP_ERROR_CODES, PublicMcpError } from '../../errors';
import { protocolErrorOf } from '../../transport/mcp-handlers/mcp-error.utils';
import { SkillBundleNotLoadedError } from '../errors/skill-bundle-not-loaded.error';

describe('SkillBundleNotLoadedError', () => {
  const error = new SkillBundleNotLoadedError('the first bundle has not loaded yet');

  it('is a public 503 error with the SKILL_BUNDLE_NOT_LOADED code and the reason in its message', () => {
    expect(error).toBeInstanceOf(PublicMcpError);
    expect(error).toBeInstanceOf(SkillBundleNotLoadedError);
    expect(error.statusCode).toBe(503);
    expect(error.code).toBe('SKILL_BUNDLE_NOT_LOADED');
    expect(error.message).toBe('No skill bundle is loaded: the first bundle has not loaded yet');
  });

  it('answers a JSON-RPC request with its code and retryable in data, and its error id', () => {
    const answered = answeredAsJsonRpc(error);

    expect(answered).toBeInstanceOf(McpError);
    expect(answered.code).toBe(MCP_ERROR_CODES.INTERNAL_ERROR);
    expect(answered.message).toContain('No skill bundle is loaded: the first bundle has not loaded yet');
    expect(answered.data).toMatchObject({
      code: 'SKILL_BUNDLE_NOT_LOADED',
      retryable: true,
      errorId: error.errorId,
      timestamp: expect.any(String),
    });
  });

  it('answers a tool call with the same text, and retryable in _meta', () => {
    const result = error.toMcpError();

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      { type: 'text', text: 'No skill bundle is loaded: the first bundle has not loaded yet' },
    ]);
    expect(result._meta).toMatchObject({ code: 'SKILL_BUNDLE_NOT_LOADED', errorId: error.errorId, retryable: true });
  });
});

/** The JSON-RPC error a client receives for `error` on a `resources/read`. */
function answeredAsJsonRpc(error: unknown): { code: number; message: string; data?: unknown } {
  return protocolErrorOf(error, { method: 'resources/read' }) as unknown as {
    code: number;
    message: string;
    data?: unknown;
  };
}
