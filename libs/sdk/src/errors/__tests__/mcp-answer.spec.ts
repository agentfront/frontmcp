/**
 * One error contract (#1704): `toMcpAnswer` answers every error the way its class says, on every path, thrown or
 * passed to `this.fail()`, and recognises a FrontMCP error by its brand, so another copy of the SDK answers the same.
 */
import { AuthorityDeniedError } from '@frontmcp/auth';
import { ConcurrencyLimitError } from '@frontmcp/guard';
import { frameworkMcpError, McpError as ProtocolMcpError } from '@frontmcp/protocol';
import { FRONTMCP_ERROR_BRAND, isFrontMcpError } from '@frontmcp/utils';

import { FlowControl } from '../../common/interfaces/flow.interface';
import { JsonRpcReplayError } from '../../task/flows/tasks-result.flow';
import { entryFailure, toMcpAnswer, type McpAnswer } from '../mcp-answer';
import {
  EntryUnavailableError,
  GenericServerError,
  InternalMcpError,
  MASKED_ERROR_HINT,
  PublicMcpError,
  RateLimitError,
  ResourceNotFoundError,
  ToolError,
  ToolExecutionError,
} from '../mcp.error';
import { InputRequiredSignal, MissingClientCapabilityError } from '../mrtr.error';
import { RemotePromptNotFoundError, RemoteToolNotFoundError } from '../remote.errors';
import { TaskAugmentationRequiredError, TaskConcurrencyLimitError } from '../task.error';
import { ToolCredentialsRequiredError } from '../tool-credentials-required.error';

type SecondCopy = typeof import('./fixtures/cross-copy.fixture');

function loadSecondCopy(): SecondCopy {
  let copy: SecondCopy | undefined;
  jest.isolateModules(() => {
    copy = jest.requireActual<SecondCopy>('./fixtures/cross-copy.fixture');
  });
  if (!copy) throw new Error('the second copy did not load');
  return copy;
}

const second = loadSecondCopy();

function failed(error: Error): FlowControl {
  try {
    FlowControl.fail(error);
  } catch (signal) {
    return signal as FlowControl;
  }
}

function resultOf(answer: McpAnswer) {
  if (answer.outcome !== 'result') throw new Error(`expected a result, got ${answer.outcome}`);
  return answer.result;
}

function jsonRpcOf(answer: McpAnswer) {
  if (answer.outcome !== 'protocol') throw new Error(`expected a protocol error, got ${answer.outcome}`);
  return answer.jsonRpc;
}

const inProduction = { isDevelopment: false };
const inDevelopment = { isDevelopment: true };

describe('toMcpAnswer', () => {
  describe('the brand', () => {
    it('marks every FrontMCP error, the guard and auth packages included', () => {
      expect(isFrontMcpError(new ToolError('x'))).toBe(true);
      expect(isFrontMcpError(new InternalMcpError('x'))).toBe(true);
      expect(isFrontMcpError(new ConcurrencyLimitError('deploy', 1))).toBe(true);
      expect(isFrontMcpError(new AuthorityDeniedError({ entryType: 'Tool', entryName: 'x', deniedBy: 'roles' }))).toBe(
        true,
      );
      expect((new ToolError('x') as unknown as Record<symbol, unknown>)[FRONTMCP_ERROR_BRAND]).toBe(true);
    });

    it('is not a code alone: a look-alike error is answered as an unknown error', () => {
      const lookAlike = Object.assign(new Error('secret db url'), { code: 'TOOL_ERROR', isPublic: true });

      expect(isFrontMcpError(lookAlike)).toBe(false);
      const result = resultOf(toMcpAnswer(lookAlike, { method: 'tools/call', ...inProduction }));
      expect(result._meta.code).toBe('SERVER_ERROR');
      expect(result.content[0].text).not.toContain('secret');
    });

    it("answers another copy's errors as this copy's: code, JSON-RPC code, outcome and public data", () => {
      expect(second.ToolError).not.toBe(ToolError);

      const limited = jsonRpcOf(toMcpAnswer(new second.RateLimitError(2), { method: 'resources/read' }));
      expect(limited).toMatchObject({ code: -32603, data: { code: 'RATE_LIMIT_EXCEEDED', retryAfterMs: 2000 } });

      const missing = toMcpAnswer(new second.MissingClientCapabilityError({ sampling: {} }), { method: 'tools/call' });
      expect(missing).toMatchObject({
        outcome: 'protocol',
        httpStatus: 400,
        jsonRpc: { code: -32021, data: { requiredCapabilities: { sampling: {} } } },
      });

      const toolError = resultOf(
        toMcpAnswer(failed(new second.ToolError('Pariss?', { code: 'CITY', data: { city: 'Pariss' } })), {
          method: 'tools/call',
          stage: 'execute',
          ...inProduction,
        }),
      );
      expect(toolError.content[0].text).toBe('Pariss?');
      expect(toolError._meta).toMatchObject({ code: 'CITY', city: 'Pariss' });
    });

    it("pauses for another copy's request for input", () => {
      const signal = new second.InputRequiredSignal({}, 'state');

      expect(toMcpAnswer(failed(signal), { method: 'tools/call' })).toEqual({ outcome: 'signal', signal });
    });
  });

  describe('D1: a plain Error', () => {
    const boom = () => new Error('connect ECONNREFUSED postgres://admin:hunter2@db');

    it.each([
      ['tools/call', 'TOOL_EXECUTION_ERROR'],
      ['resources/read', 'RESOURCE_READ_ERROR'],
      ['prompts/get', 'PROMPT_EXECUTION_FAILED'],
    ])('from %s own code is %s, thrown or passed to this.fail()', (method, code) => {
      const thrown = toMcpAnswer(boom(), { method, stage: 'execute', entryName: 'x', ...inProduction });
      const viaFail = toMcpAnswer(failed(boom()), { method, stage: 'execute', entryName: 'x', ...inProduction });

      for (const answer of [thrown, viaFail]) {
        const codeOf = answer.outcome === 'result' ? answer.result._meta.code : jsonRpcOf(answer).data?.['code'];
        expect(codeOf).toBe(code);
      }
    });

    it('from a hook or framework stage is SERVER_ERROR', () => {
      const answer = toMcpAnswer(boom(), { method: 'tools/call', ...inProduction });

      expect(resultOf(answer)._meta.code).toBe('SERVER_ERROR');
      expect(answer.outcome === 'result' && answer.error).toBeInstanceOf(GenericServerError);
    });

    it('is masked in production and shown with a hint to use ToolError in development', () => {
      const masked = resultOf(toMcpAnswer(boom(), { method: 'tools/call', stage: 'execute', ...inProduction }));
      const shown = resultOf(toMcpAnswer(boom(), { method: 'tools/call', stage: 'execute', ...inDevelopment }));

      expect(masked.content[0].text).not.toContain('hunter2');
      expect(masked.content[0].text).toContain(masked._meta.errorId);
      expect(masked._meta).not.toHaveProperty('stack');
      expect(shown.content[0].text).toContain('ECONNREFUSED');
      expect(shown.content[0].text).toContain(MASKED_ERROR_HINT);
      expect(shown._meta.stack).toEqual(expect.any(String));
    });

    it('a guard error keeps its code in the entry, thrown or failed', () => {
      for (const error of [new ConcurrencyLimitError('deploy', 1), failed(new ConcurrencyLimitError('deploy', 1))]) {
        const result = resultOf(toMcpAnswer(error, { method: 'tools/call', stage: 'execute' }));
        expect(result._meta).toMatchObject({ code: 'CONCURRENCY_LIMIT', maxConcurrent: 1 });
      }
    });
  });

  describe('D1: messages for the model', () => {
    it('ToolError is public in production, with its code, data and remedy', () => {
      const error = new ToolError('City "Pariss" not found; did you mean Paris?', {
        code: 'CITY_NOT_FOUND',
        data: { suggestions: ['Paris'] },
        remedy: { say: 'Call again with city "Paris"' },
      });

      const result = resultOf(toMcpAnswer(error, { method: 'tools/call', ...inProduction }));

      expect(result.content[0].text).toBe(
        'City "Pariss" not found; did you mean Paris?\nTo fix: Call again with city "Paris"',
      );
      expect(result._meta).toEqual({
        code: 'CITY_NOT_FOUND',
        errorId: error.errorId,
        timestamp: expect.any(String),
        suggestions: ['Paris'],
        remedy: { say: 'Call again with city "Paris"' },
      });
    });

    it('a ToolError outside tools/call is a JSON-RPC -32603 with the same message and data', () => {
      const jsonRpc = jsonRpcOf(toMcpAnswer(new ToolError('Report is archived'), { method: 'prompts/get' }));

      expect(jsonRpc).toMatchObject({ code: -32603, message: 'Report is archived', data: { code: 'TOOL_ERROR' } });
    });

    it('does not let data override the contract fields', () => {
      const error = new ToolError('x', { data: { code: 'SPOOFED', errorId: 'err_spoofed' } });

      expect(resultOf(toMcpAnswer(error, { method: 'tools/call' }))._meta).toMatchObject({
        code: 'TOOL_ERROR',
        errorId: error.errorId,
      });
    });
  });

  describe('D2: the JSON-RPC code', () => {
    it("is the class's toJsonRpcError() code, then its mcpErrorCode, then its status's", () => {
      expect(jsonRpcOf(toMcpAnswer(new ResourceNotFoundError('a://b'), { method: 'resources/read' })).code).toBe(
        -32002,
      );
      expect(jsonRpcOf(toMcpAnswer(new RemoteToolNotFoundError('app', 't'), { method: 'prompts/get' })).code).toBe(
        -32602,
      );
      expect(jsonRpcOf(toMcpAnswer(new RemotePromptNotFoundError('app', 'p'), { method: 'prompts/get' })).code).toBe(
        -32602,
      );
      expect(jsonRpcOf(toMcpAnswer(new PublicMcpError('bad', 'BAD', 400), { method: 'prompts/get' })).code).toBe(
        -32602,
      );
    });

    it.each([
      [429, -32603],
      [408, -32603],
      [409, -32603],
      [503, -32603],
      [404, -32602],
      [401, -32001],
      [403, -32003],
      [413, -32600],
    ])('maps status %i to %i when the class declares no code', (status, code) => {
      const error = new PublicMcpError('refused', 'REFUSED', status);

      expect(jsonRpcOf(toMcpAnswer(error, { method: 'resources/read' })).code).toBe(code);
    });

    it('answers a rate limit -32603 with data.retryAfterMs, not -32602 "Invalid params"', () => {
      expect(jsonRpcOf(toMcpAnswer(new RateLimitError(3), { method: 'resources/read' }))).toMatchObject({
        code: -32603,
        data: { code: 'RATE_LIMIT_EXCEEDED', retryAfterMs: 3000 },
      });
    });

    it("names the task cap TASK_CONCURRENCY_LIMIT, apart from the guard's CONCURRENCY_LIMIT", () => {
      expect(resultOf(toMcpAnswer(new TaskConcurrencyLimitError(4), { method: 'tools/call' }))._meta).toMatchObject({
        code: 'TASK_CONCURRENCY_LIMIT',
        maxConcurrent: 4,
      });
    });

    it('answers a missing resource -32602 on protocol 2026-07-28', () => {
      const notFound = new ResourceNotFoundError('a://b');

      expect(jsonRpcOf(toMcpAnswer(notFound, { method: 'resources/read', protocolVersion: '2026-07-28' })).code).toBe(
        -32602,
      );
      expect(jsonRpcOf(toMcpAnswer(notFound, { method: 'resources/read', protocolVersion: '2025-11-25' })).code).toBe(
        -32002,
      );
    });
  });

  describe('D6: the same fields in _meta and data', () => {
    it('carries code, errorId, timestamp, remedy and the public data in both shapes', () => {
      const error = new EntryUnavailableError('Tool', 'deploy', { env: ['production'] }, { env: 'dev' }, ['env']);

      const meta = resultOf(toMcpAnswer(error, { method: 'tools/call', ...inProduction }))._meta;
      const data = jsonRpcOf(toMcpAnswer(error, { method: 'resources/read', ...inProduction })).data;

      const { timestamp: _metaTime, ...metaFields } = meta;
      const { timestamp: _dataTime, ...dataFields } = data as typeof meta;
      expect(metaFields).toEqual(dataFields);
      expect(metaFields).toMatchObject({
        code: 'ENTRY_UNAVAILABLE',
        errorId: error.errorId,
        entryType: 'Tool',
        entry: 'deploy',
        missingAxes: ['env'],
        remedy: expect.any(Object),
      });
    });

    it('sends the stack only in development', () => {
      const error = new PublicMcpError('nope');

      expect(jsonRpcOf(toMcpAnswer(error, { method: 'resources/read', ...inProduction })).data).not.toHaveProperty(
        'stack',
      );
      expect(jsonRpcOf(toMcpAnswer(error, { method: 'resources/read', ...inDevelopment })).data).toHaveProperty(
        'stack',
      );
    });
  });

  describe('outcome', () => {
    it.each([
      ['thrown', (error: Error) => error],
      ['failed', (error: Error) => failed(error)],
    ])('answers a protocol-level error in tools/call as JSON-RPC, %s', (_how, raise) => {
      expect(
        jsonRpcOf(toMcpAnswer(raise(new TaskAugmentationRequiredError('t')), { method: 'tools/call' })),
      ).toMatchObject({ code: -32601, data: { code: 'TASK_AUGMENTATION_REQUIRED' } });
      // D4: credentials the user must connect are an isError result (or URL elicitation), never -32001
      expect(
        toMcpAnswer(raise(new ToolCredentialsRequiredError({ toolId: 't', providers: ['github'] })), {
          method: 'tools/call',
        }),
      ).toMatchObject({ outcome: 'result', result: { isError: true, _meta: { tool: 't', providers: ['github'] } } });
      expect(
        toMcpAnswer(raise(new MissingClientCapabilityError({ sampling: {} })), { method: 'tools/call' }),
      ).toMatchObject({ outcome: 'protocol', httpStatus: 400, jsonRpc: { code: -32021 } });
    });

    it('pauses for a request for input, thrown or failed', () => {
      const signal = new InputRequiredSignal({}, 'state');

      expect(toMcpAnswer(signal, { method: 'tools/call' })).toEqual({ outcome: 'signal', signal });
      expect(toMcpAnswer(failed(signal), { method: 'prompts/get' })).toEqual({ outcome: 'signal', signal });
    });
  });

  describe('JSON-RPC errors already built', () => {
    it('keep the code and data of a protocol error FrontMCP built, without the message prefix', () => {
      expect(jsonRpcOf(toMcpAnswer(frameworkMcpError(-32601, 'nope', { x: 1 }), { method: 'tools/call' }))).toEqual({
        code: -32601,
        message: 'nope',
        data: { x: 1 },
      });
    });

    it('answer a raw protocol error a hook or a dependency throws like a plain Error: masked in production', () => {
      const raw = new ProtocolMcpError(-32602, 'db password rejected for admin', { connection: 'postgres://admin' });

      const answer = jsonRpcOf(toMcpAnswer(raw, { method: 'prompts/get', isDevelopment: false }));

      expect(answer.code).toBe(-32603);
      expect(answer.message).not.toContain('db password');
      expect(JSON.stringify(answer.data)).not.toContain('postgres://');
      expect(answer.data).toMatchObject({ code: 'SERVER_ERROR' });
    });

    it('mask an error that only has the shape of a stored task outcome', () => {
      const lookalike = Object.assign(new Error('internal detail'), {
        code: -32021,
        toJsonRpcError: () => ({ code: -32021, message: 'internal detail' }),
      });

      expect(jsonRpcOf(toMcpAnswer(lookalike, { method: 'tasks/result', isDevelopment: false }))).toMatchObject({
        code: -32603,
        data: { code: 'SERVER_ERROR' },
      });
    });

    it("keep a task's stored outcome exactly, as tasks/result replays it", () => {
      const replay = new JsonRpcReplayError(-32021, 'needs sampling', { requiredCapabilities: {} }, 'task-1');

      expect(jsonRpcOf(toMcpAnswer(replay, { method: 'tasks/result' }))).toEqual({
        code: -32021,
        message: 'needs sampling',
        data: { requiredCapabilities: {} },
      });
    });
  });

  describe('logging', () => {
    it('logs each answered error once, with its errorId', () => {
      const logger = { error: jest.fn(), warn: jest.fn() };
      const error = new ToolExecutionError('t', new Error('db down'));

      toMcpAnswer(error, { method: 'tools/call', logger });
      toMcpAnswer(error, { method: 'tools/call', logger });
      toMcpAnswer(new PublicMcpError('bad input'), { method: 'tools/call', logger });

      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(logger.error.mock.calls[0][1]).toMatchObject({ errorId: error.errorId, code: 'TOOL_EXECUTION_ERROR' });
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });
  });
});

describe('entryFailure', () => {
  const wrap = (cause: Error | undefined) => new ToolExecutionError('t', cause);

  it('wraps an error that is not FrontMCP, thrown or passed to this.fail()', () => {
    const cause = new Error('boom');

    expect(entryFailure(cause, wrap)).toBeInstanceOf(ToolExecutionError);
    const viaFail = entryFailure(failed(cause), wrap) as FlowControl & { originalError?: unknown };
    expect(viaFail).toBeInstanceOf(FlowControl);
    expect(viaFail.originalError).toBeInstanceOf(ToolExecutionError);
    expect((viaFail.originalError as ToolExecutionError).originalError).toBe(cause);
    expect(viaFail.message).toBe('boom');
  });

  it('passes a FrontMCP error and any other FlowControl as they are', () => {
    const limit = new ConcurrencyLimitError('t', 1);
    const fail = failed(new ToolError('nope'));
    let respond: unknown;
    try {
      FlowControl.respond({ content: [] });
    } catch (signal) {
      respond = signal;
    }

    expect(entryFailure(limit, wrap)).toBe(limit);
    expect(entryFailure(fail, wrap)).toBe(fail);
    expect(entryFailure(respond, wrap)).toBe(respond);
  });
});
