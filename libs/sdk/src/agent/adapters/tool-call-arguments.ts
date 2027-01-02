import { type AgentCompletion, type AgentToolCall } from '../../common';

const NOT_AN_OBJECT = 'its arguments are not a JSON object';
const CUT_OFF = 'the reply was cut off in this call, so its arguments may be incomplete';

/**
 * A tool call with the arguments the provider sent as text. No text means no arguments. Text that isn't a JSON object
 * gives a call with `argumentsError`, which the agent loop answers to the model as failed instead of running it.
 */
export function toolCallFromText(id: string, name: string, text: string | undefined): AgentToolCall {
  if (!text) return { id, name, arguments: {} };
  try {
    return toolCallFromInput(id, name, JSON.parse(text));
  } catch {
    return { id, name, arguments: {}, argumentsError: NOT_AN_OBJECT };
  }
}

/** A tool call with the arguments the provider sent as a value, checked as {@link toolCallFromText} does. */
export function toolCallFromInput(id: string, name: string, input: unknown): AgentToolCall {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? { id, name, arguments: input as Record<string, unknown> }
    : { id, name, arguments: {}, argumentsError: NOT_AN_OBJECT };
}

/** A call whose arguments haven't arrived yet: it is not run when the reply ends before they do. */
export function unfinishedToolCall(id: string, name: string): AgentToolCall {
  return { id, name, arguments: {}, argumentsError: CUT_OFF };
}

/** Whether a reply that ended for this reason was stopped before the model was done. */
export function endedEarly(finishReason: AgentCompletion['finishReason']): boolean {
  return finishReason === 'length' || finishReason === 'content_filter';
}

/** The tool calls of a reply. The last one of a reply that was stopped early may be half of what the model meant. */
export function withCutOffCall(toolCalls: AgentToolCall[], stoppedEarly: boolean): AgentToolCall[] {
  const last = toolCalls[toolCalls.length - 1];
  return stoppedEarly && last ? [...toolCalls.slice(0, -1), unfinishedToolCall(last.id, last.name)] : toolCalls;
}
