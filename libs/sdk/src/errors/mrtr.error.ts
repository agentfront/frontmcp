/**
 * Multi Round-Trip Requests (MRTR) signals — protocol 2026-07-28, SEP-2322.
 *
 * 2026-07-28 removed the server→client request direction. When a server needs
 * sampling, elicitation, or roots it can no longer ask inline; it answers the
 * ORIGINAL request with an `InputRequiredResult` and the client retries with
 * the answers attached.
 *
 * These are control-flow signals, not failures: `InputRequiredSignal` unwinds
 * the tool out of `execute()` so the dispatcher can turn the pending request
 * into an interim result.
 */

import type { InputRequests } from '@frontmcp/protocol';

import { MCP_ERROR_CODES, PublicMcpError } from './mcp.error';

/** What gives a signal its `requestState` when the answer is built: the request's `MrtrExchange`. */
export interface RequestStateSource {
  requestState(): string;
  /** Lets the calls still at work settle what they carry (see `MrtrExchange.beforeAsking`). */
  settle?(): Promise<void>;
}

/** The `requestState` of a signal: as it was given, or as its source has it now. */
export function requestStateOf(state: string | RequestStateSource): string {
  return typeof state === 'string' ? state : state.requestState();
}

/** Lets a signal's source settle, before the answer is built from the signal. */
export async function settleStateOf(state: string | RequestStateSource): Promise<void> {
  if (typeof state !== 'string') await state.settle?.();
}

/**
 * Raised when execution cannot continue without client-supplied input.
 *
 * Carries the requests to embed in `InputRequiredResult.inputRequests` plus the
 * opaque `requestState` the client must echo back on the retry.
 */
export class InputRequiredSignal extends PublicMcpError {
  readonly #state: string | RequestStateSource;

  constructor(
    /** Server-assigned keys → the request each one stands for. */
    public readonly inputRequests: InputRequests,
    /** Opaque blob the client returns verbatim; encodes answers gathered so far. A source is read when it is needed. */
    state: string | RequestStateSource,
  ) {
    super('Additional input required', 'INPUT_REQUIRED', 200);
    this.#state = state;
  }

  get requestState(): string {
    return requestStateOf(this.#state);
  }

  /** To await before the answer is built: the `requestState` then has what the request's other calls carry. */
  settle(): Promise<void> {
    return settleStateOf(this.#state);
  }
}

/**
 * Raised when a request needs a client capability the client did not declare.
 *
 * Under 2026-07-28 capabilities are per-request, so this is a plain validation
 * failure (`400` + `-32021`) rather than a session-level negotiation problem.
 */
/**
 * Raised when sampling or roots is requested outside protocol 2026-07-28.
 *
 * Both features are only reachable through MRTR in FrontMCP: earlier revisions
 * delivered them as server-initiated requests, a direction this SDK has never
 * implemented. Failing loudly beats hanging on a request no one will answer.
 */
export class SamplingNotAvailableError extends PublicMcpError {
  constructor(feature = 'sampling/createMessage') {
    super(
      `${feature} requires an MCP client speaking protocol 2026-07-28 (Multi Round-Trip Requests)`,
      'MRTR_REQUIRED',
      400,
    );
  }
}

export class MissingClientCapabilityError extends PublicMcpError {
  /** `-32021` on every path, a task's stored outcome included, with HTTP 400 where the transport answers at HTTP level. */
  readonly mcpErrorCode = MCP_ERROR_CODES.MISSING_REQUIRED_CLIENT_CAPABILITY;
  override readonly outcome = 'protocol';

  constructor(
    /** The capability set the server needs, in `ClientCapabilities` shape. */
    public readonly requiredCapabilities: Record<string, unknown>,
    message = 'Request requires a client capability that was not declared',
  ) {
    super(message, 'MISSING_REQUIRED_CLIENT_CAPABILITY', 400);
  }

  override publicData(): { requiredCapabilities: Record<string, unknown> } {
    return { requiredCapabilities: this.requiredCapabilities };
  }
}

/**
 * Whether an error is an MRTR signal that the 2026-07-28 dispatcher answers
 * (an `input_required` result or `-32021`), rather than a failure to report.
 */
export function isMrtrSignal(error: unknown): error is InputRequiredSignal | MissingClientCapabilityError {
  return error instanceof InputRequiredSignal || error instanceof MissingClientCapabilityError;
}
