import { FlowControl } from '../../common/interfaces/flow.interface';
import {
  CALL_TOOL_PASS_THROUGH_CODES,
  CalledToolError,
  isCalledToolError,
  passesThroughCallTool,
} from '../called-tool.error';
import { ElicitationFallbackRequired } from '../elicitation.error';
import { toMcpAnswer } from '../mcp-answer';
import { InvalidInputError, PublicMcpError, ToolExecutionError } from '../mcp.error';
import { InputRequiredSignal, MissingClientCapabilityError } from '../mrtr.error';
import { TaskAugmentationRequiredError } from '../task.error';
import { ToolCredentialsRequiredError } from '../tool-credentials-required.error';

const SECRET = 'connect ECONNREFUSED 10.0.3.7:5432 (user=orders_rw)';

/** An error made by another copy of the SDK: branded, with its code, but not an instance of this copy's classes. */
function otherCopyError(code: string): Error {
  const error = new Error('from another copy') as Error & { code: string };
  error.code = code;
  (error as unknown as Record<symbol, unknown>)[Symbol.for('frontmcp.error')] = true;
  return error;
}

describe('CalledToolError', () => {
  it('names the called tool and carries its public error as cause, innerCode and innerTool', () => {
    const inner = new PublicMcpError("There's no ticket T-9.", 'NO_TICKET', 404);
    const error = new CalledToolError('get_ticket', inner);

    expect(error.code).toBe('CALLED_TOOL_FAILED');
    expect(error.cause).toBe(inner);
    expect(error.isPublic).toBe(true);
    expect(error.message).toBe(`Tool "get_ticket" failed: There's no ticket T-9.`);
    expect(error.getPublicMessage()).toBe(error.message);
    expect(error.publicData()).toEqual({ innerCode: 'NO_TICKET', innerTool: 'get_ticket' });
    expect(isCalledToolError(error)).toBe(true);
    expect(isCalledToolError(inner)).toBe(false);
  });

  it("answers an uncaught failure as the caller's isError result, with innerCode and innerTool in _meta", () => {
    const answer = toMcpAnswer(new CalledToolError('get_ticket', new InvalidInputError('id must be a string')), {
      method: 'tools/call',
      isDevelopment: false,
    });

    expect(answer.outcome).toBe('result');
    if (answer.outcome !== 'result') return;
    expect(answer.result.content[0].text).toBe('Tool "get_ticket" failed: id must be a string');
    expect(answer.result._meta).toMatchObject({
      code: 'CALLED_TOOL_FAILED',
      innerCode: 'INVALID_INPUT',
      innerTool: 'get_ticket',
    });
  });

  it('masks an internal inner error in production, and shows it in development with the masking hint', () => {
    const error = new CalledToolError('lookup_orders', new ToolExecutionError('lookup_orders', new Error(SECRET)));

    const production = toMcpAnswer(error, { method: 'tools/call', isDevelopment: false });
    const development = toMcpAnswer(error, { method: 'tools/call', isDevelopment: true });

    expect(error.isPublic).toBe(false);
    if (production.outcome !== 'result' || development.outcome !== 'result') throw new Error('expected results');
    expect(production.result.content[0].text).toBe(
      `Tool "lookup_orders" failed. Please contact support with error ID: ${error.errorId}`,
    );
    expect(JSON.stringify(production.result)).not.toContain('ECONNREFUSED');
    expect(production.result._meta).toMatchObject({ innerCode: 'TOOL_EXECUTION_ERROR', innerTool: 'lookup_orders' });
    expect(development.result.content[0].text).toContain(SECRET);
    expect(development.result.content[0].text).toContain('production masks this message');
  });

  it("answers -32603 outside tools/call, not the inner error's -32602", () => {
    const answer = toMcpAnswer(new CalledToolError('get_ticket', new InvalidInputError('bad')), {
      method: 'resources/read',
      isDevelopment: false,
    });

    expect(answer.outcome).toBe('protocol');
    if (answer.outcome !== 'protocol') return;
    expect(answer.jsonRpc.code).toBe(-32603);
    expect(answer.jsonRpc.data).toMatchObject({ code: 'CALLED_TOOL_FAILED', innerCode: 'INVALID_INPUT' });
  });

  it("logs the called tool's own message and error id", () => {
    const inner = new ToolExecutionError('lookup_orders', new Error(SECRET));
    const error = new CalledToolError('lookup_orders', inner);

    expect(error.getInternalMessage()).toContain(`inner error ID: ${inner.errorId}`);
    expect(error.getInternalMessage()).toContain(SECRET);
  });

  it("wraps an error that is not FrontMCP's, and an early exit of the flow, as internal", () => {
    expect(new CalledToolError('hook_failed', new Error(SECRET)).isPublic).toBe(false);
    expect(new CalledToolError('ended', new FlowControl('abort', null)).isPublic).toBe(false);
  });
});

describe('passesThroughCallTool', () => {
  it('passes the signals the client or the user must handle', () => {
    const signals = [
      new InputRequiredSignal({}, 'state'),
      new ToolCredentialsRequiredError({ toolId: 'deploy', providers: ['github'] }),
      new MissingClientCapabilityError({ sampling: {} }),
      new TaskAugmentationRequiredError('report'),
      new ElicitationFallbackRequired('elicit-1', 'Deploy?', {}, 'deploy', {}, 1000),
    ];

    for (const signal of signals) expect(passesThroughCallTool(signal)).toBe(true);
    expect([...CALL_TOOL_PASS_THROUGH_CODES]).toEqual(
      expect.arrayContaining(['AUTHORIZATION_REQUIRED', 'TASK_AUGMENTATION_NOT_SUPPORTED']),
    );
  });

  it('recognises a signal of another copy of the SDK by its brand and code', () => {
    expect(passesThroughCallTool(otherCopyError('INPUT_REQUIRED'))).toBe(true);
    expect(passesThroughCallTool(otherCopyError('NO_TICKET'))).toBe(false);
  });

  it('does not pass a failure, or an unbranded error with a signal code', () => {
    expect(passesThroughCallTool(new InvalidInputError('bad'))).toBe(false);
    expect(passesThroughCallTool(Object.assign(new Error('x'), { code: 'INPUT_REQUIRED' }))).toBe(false);
    expect(passesThroughCallTool(undefined)).toBe(false);
  });
});
