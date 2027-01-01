/**
 * What a log line shows of a text its caller or another server chose: a bounded part of it. A request is logged before
 * its caller is known, so what one request adds to the log does not grow with the request.
 */

/** The most characters a log line shows of one field of a request: a method, an id, a name, a header. */
export const MAX_LOGGED_FIELD = 200;

/** The most characters a log line shows of an error's message, which can hold a request's text. */
export const MAX_LOGGED_MESSAGE = 1_000;

/** The most characters a log line shows of an error's stack, or of the data a widget logs. */
export const MAX_LOGGED_BLOCK = 4_000;

/** `text`, or its first `maxLength` characters and how many follow. */
export function cutForLog(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength)}… (${text.length - maxLength} more characters)`;
}

/** One field of a request as a log line shows it. A field that is no text, number or boolean shows as its kind. */
export function requestTextForLog(value: unknown): string | number | boolean | null | undefined {
  if (typeof value === 'string') return cutForLog(value, MAX_LOGGED_FIELD);
  if (typeof value === 'object' && value !== null) return Array.isArray(value) ? '(list)' : '(object)';
  return value as number | boolean | null | undefined;
}

/** An error's message as a log line shows it. */
export function errorMessageForLog(error: unknown): string {
  return cutForLog(error instanceof Error ? error.message : String(error), MAX_LOGGED_MESSAGE);
}

/** An error's stack as a log line shows it: its message is cut first, so the frames stay. */
export function errorStackForLog(error: unknown): string | undefined {
  if (!(error instanceof Error) || typeof error.stack !== 'string') return undefined;
  const { message, stack } = error;
  const shown = message.length > MAX_LOGGED_MESSAGE ? stack.replace(message, () => errorMessageForLog(error)) : stack;
  return cutForLog(shown, MAX_LOGGED_BLOCK);
}

/** A value as a log line shows it: itself, or the start of its JSON when that is long. */
export function dataForLog(data: unknown): unknown {
  if (typeof data === 'string') return cutForLog(data, MAX_LOGGED_BLOCK);
  if (typeof data !== 'object' || data === null) return data;
  let json: string | undefined;
  try {
    json = JSON.stringify(data);
  } catch {
    return '(object)'; // It holds itself, or a value JSON has not
  }
  return json !== undefined && json.length > MAX_LOGGED_BLOCK ? cutForLog(json, MAX_LOGGED_BLOCK) : data;
}
