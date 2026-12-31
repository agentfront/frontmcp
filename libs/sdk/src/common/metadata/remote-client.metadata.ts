import { internalZ as z } from '@frontmcp/lazy-zod';
import { type AuthInfo } from '@frontmcp/protocol';

import type { RawZodShape } from '../types';

/** The call during which a remote asks for input. */
export interface RemoteInputCall {
  /** The id of the remote app that asks. */
  appId: string;
  /** Whose call it is. */
  authInfo?: Partial<AuthInfo>;
}

type RemoteInputHandler = (
  params: Record<string, unknown>,
  call: RemoteInputCall,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

/** Who answers the questions a remote asks during a call. One handler answers for every caller, so it gets the caller. */
export interface RemoteInputHandlers {
  /** Answers an `elicitation/create`: `{ action: 'accept', content }`, `{ action: 'decline' }` or `{ action: 'cancel' }`. */
  onElicit?: RemoteInputHandler;
  /** Answers a `sampling/createMessage`. */
  onSample?: RemoteInputHandler;
}

/** What this server does as the client of a remote MCP server. */
export interface RemoteClientOptions {
  /**
   * Take the background tasks that a remote on protocol 2026-07-28 answers a tool call with, and wait for their result.
   * `false` tells the remote that calls need their result at once.
   * @default true
   */
  tasks?: boolean;
  /**
   * The longest a tool call waits for its background task and for answers to the remote's questions, in milliseconds.
   * Each question before the task starts the time anew. `transportOptions.timeout` stays the limit on each request.
   * A task still running then is asked to stop.
   * @default 300000
   */
  maxWaitMs?: number;
  /** Who answers questions that a remote on protocol 2026-07-28 asks. Without a handler, a question fails the call. */
  input?: RemoteInputHandlers;
  /**
   * Tell the remote that its MCP Apps pages can be shown (`io.modelcontextprotocol/ui`), for a remote that offers its
   * pages only then. All callers of this server share what the remote is told, so set it when their hosts show pages.
   * @default false
   */
  ui?: boolean;
}

export const DEFAULT_REMOTE_MAX_WAIT_MS = 300_000;

const inputHandlerSchema = z.custom<RemoteInputHandler>((value) => typeof value === 'function', {
  message: 'must be a function',
});

export const remoteClientOptionsSchema = z.strictObject({
  tasks: z.boolean().optional(),
  maxWaitMs: z.number().int().positive().optional(),
  input: z
    .strictObject({
      onElicit: inputHandlerSchema.optional(),
      onSample: inputHandlerSchema.optional(),
    } satisfies RawZodShape<RemoteInputHandlers>)
    .optional(),
  ui: z.boolean().optional(),
} satisfies RawZodShape<RemoteClientOptions>);
