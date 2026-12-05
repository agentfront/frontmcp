/**
 * CodeCall's error classes are FrontMCP error classes (#1704): wherever one reaches a client it keeps its code, and a
 * public message, instead of a masked `TOOL_EXECUTION_ERROR`; a hidden tool's refusal is the SDK's unknown tool.
 */
import 'reflect-metadata';

import { isClientFacingError, ToolNotFoundError as SdkToolNotFoundError, toMcpAnswer } from '@frontmcp/sdk';

import { SelfReferenceError, ToolAccessDeniedError, ToolNotFoundError } from '../errors/tool-call.errors';

function answerOf(error: unknown) {
  return toMcpAnswer(error, {
    method: 'tools/call',
    stage: 'execute',
    entryName: 'codecall.execute',
    isDevelopment: false,
  });
}

describe('CodeCall error classes in the error contract', () => {
  it('are FrontMCP errors', () => {
    for (const error of [
      new SelfReferenceError('codecall.execute'),
      new ToolAccessDeniedError('admin:delete', 'blocked namespace admin'),
      new ToolNotFoundError('users:list'),
    ]) {
      expect(isClientFacingError(error)).toBe(true);
    }
  });

  it('answers SelfReferenceError with SELF_REFERENCE and its message in production', () => {
    expect(answerOf(new SelfReferenceError('codecall.execute'))).toMatchObject({
      outcome: 'result',
      result: {
        isError: true,
        content: [
          { text: 'Self-reference attack: Attempted to call CodeCall tool "codecall.execute" from within AgentScript' },
        ],
        _meta: { code: 'SELF_REFERENCE', tool: 'codecall.execute' },
      },
    });
  });

  it('answers ToolAccessDeniedError with ACCESS_DENIED, without the reason', () => {
    const answer = answerOf(new ToolAccessDeniedError('admin:delete', 'blocked namespace admin'));

    expect(answer).toMatchObject({
      outcome: 'result',
      result: {
        content: [{ text: 'Access denied for tool "admin:delete"' }],
        _meta: { code: 'ACCESS_DENIED', tool: 'admin:delete' },
      },
    });
    expect(JSON.stringify(answer.outcome === 'result' ? answer.result : {})).not.toContain('blocked namespace');
  });

  it("answers a hidden tool's ToolNotFoundError as the SDK answers an unknown tool", () => {
    const hidden = answerOf(new ToolNotFoundError('users:list'));
    const unknown = answerOf(new SdkToolNotFoundError('users:list'));

    expect(new ToolNotFoundError('users:list')).toBeInstanceOf(SdkToolNotFoundError);
    expect(hidden.outcome).toBe(unknown.outcome);
    if (hidden.outcome === 'result' && unknown.outcome === 'result') {
      expect(hidden.result.content).toEqual(unknown.result.content);
      expect(hidden.result._meta.code).toBe('TOOL_NOT_FOUND');
    }
    if (hidden.outcome === 'protocol' && unknown.outcome === 'protocol') {
      expect(hidden.jsonRpc.code).toBe(unknown.jsonRpc.code);
      expect(hidden.jsonRpc.data).toMatchObject({ code: 'TOOL_NOT_FOUND' });
    }
  });
});
