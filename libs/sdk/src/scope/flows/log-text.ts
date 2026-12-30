const MAX_LOGGED_CHARACTERS = 200;
const MAX_LOGGED_ERROR_CHARACTERS = 1_000;
const MAX_LOGGED_STACK_CHARACTERS = 2_000;

/** A text of a caller as a log line may show it: its start, and its length where that is not all. Undefined for no text. */
export function textForLog(value: unknown, limit = MAX_LOGGED_CHARACTERS): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}... (${value.length} characters)`;
}

/** The message of an error, which can hold a text of a caller, as a log line may show it. */
export function errorTextForLog(message: unknown): string | undefined {
  return textForLog(message, MAX_LOGGED_ERROR_CHARACTERS);
}

/** The stack of an error as a log line may show it. It starts with the message, which leaves room for the frames. */
export function stackForLog(stack: unknown): string | undefined {
  if (typeof stack !== 'string') return undefined;
  const framesAt = Math.max(stack.indexOf('\n    at '), 0);
  return `${textForLog(stack.slice(0, framesAt))}${textForLog(stack.slice(framesAt), MAX_LOGGED_STACK_CHARACTERS)}`;
}

/** The `id` of a JSON-RPC message as a log line may show it. */
export function idForLog(id: unknown): string | number | undefined {
  return typeof id === 'number' ? id : textForLog(id);
}
