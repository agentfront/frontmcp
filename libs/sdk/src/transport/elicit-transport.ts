import { toJSONSchema, type ZodType } from '@frontmcp/lazy-zod';
import { ElicitResultSchema, ErrorCode, McpError, type McpServer } from '@frontmcp/protocol';
import { awaitOutsideRequest } from '@frontmcp/utils';

import { type ElicitOptions, type ElicitResult } from '../elicitation';
import { ELICITATION_META_KEY } from '../elicitation/elicitation-meta';
import { cleanUpElicitation } from '../elicitation/helpers/clean-up-elicitation';
import { ElicitationTimeoutError } from '../errors';
import { onConnection } from '../notification/request-connection';
import { type Scope } from '../scope/scope.instance';

export interface ElicitTransportOptions {
  /** The session the question is asked in. */
  sessionId: string;
  /** With `'http'`, a client without elicitation gets the instructions of the fallback at once: its call does not wait. */
  type: 'in-memory' | 'http';
}

/** The JSON Schema of a form: one that goes out over HTTP is flat, as MCP asks. */
async function requestedSchemaOf(schema: ZodType, isInProcess: boolean): Promise<Record<string, unknown>> {
  if (isInProcess) return toJSONSchema(schema) as Record<string, unknown>;
  const { elicitRequestedSchemaOf } = await import('../schema/entry-schema.js');
  return elicitRequestedSchemaOf(schema);
}

/**
 * How `this.elicit()` asks the client connected to `mcpServer`, on the stream of the call that asks. The question and the
 * answer run the same hookable `elicitation:request` / `elicitation:result` flows as on the Node HTTP transports.
 */
export function elicitTransportOf(scope: Scope, mcpServer: McpServer, options: ElicitTransportOptions) {
  const { sessionId, type } = options;
  const isInProcess = type === 'in-memory';
  const transport = {
    type,
    sendElicitRequest: async <S extends ZodType>(
      relatedRequestId: number | string,
      message: string,
      requestedSchema: S,
      elicitOptions?: ElicitOptions,
    ): Promise<ElicitResult<S extends ZodType<infer O> ? O : unknown>> => {
      const asked = await scope.runFlowForOutput('elicitation:request', {
        relatedRequestId,
        sessionId,
        message,
        requestedSchema: await requestedSchemaOf(requestedSchema, isInProcess),
        options: elicitOptions,
      });
      const { elicitId, expiresAt, requestParams, pendingRecord } = asked;
      const ttl = Math.max(expiresAt - Date.now(), 0);
      const inProcessMeta = isInProcess ? { _meta: { [ELICITATION_META_KEY]: { elicitId, expiresAt } } } : {};
      let answer: { action: 'accept' | 'cancel' | 'decline'; content?: unknown };
      try {
        // The client's capabilities were checked by `this.elicit()` (the SDK server may not have seen its initialize)
        answer = await awaitOutsideRequest(
          // Only the wait steps aside, after the request flow read the context in the request's turn (#1869)
          mcpServer.request(
            { method: 'elicitation/create', params: { ...requestParams, ...inProcessMeta } as never },
            ElicitResultSchema,
            { relatedRequestId, timeout: ttl },
          ),
        );
      } catch (error) {
        // (The tool gets the error at once, however long the store takes)
        void cleanUpElicitation(scope.logger, elicitId, () =>
          scope.elicitationStore?.deletePending(sessionId, elicitId, pendingRecord.questionId),
        );
        if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
          throw new ElicitationTimeoutError(elicitId, ttl);
        }
        throw error;
      }
      // Several questions of one connection may be open, also under one id: the answer is checked against its own (#1869)
      const { questionId } = pendingRecord;
      const output = await scope.runFlow('elicitation:result', { sessionId, elicitId, questionId, result: answer });
      return (output?.result ?? { status: answer.action }) as ElicitResult<S extends ZodType<infer O> ? O : unknown>;
    },
  };
  return onConnection(transport, mcpServer);
}
