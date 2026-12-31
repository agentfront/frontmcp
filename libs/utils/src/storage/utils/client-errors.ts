/**
 * An error of a store's client says why the store refused a command. The command, with its keys and values, is not part
 * of it.
 */

/** From where on an error text of `@upstash/redis`, `fetch` or Redis quotes the command, an answer or the URL. */
const QUOTED_PART =
  /(?:(?:, command was|, with args beginning with| Received):|(Unable to parse response body|Failed to parse URL|URL that includes credentials)(?::| from) )[\s\S]*$/;

/** The header with the token of the store, as `fetch` quotes one it refuses. */
const QUOTED_TOKEN = /"Bearer [\s\S]*"/;

/** `error` with the reason of the store alone. */
export function withoutCommand(error: unknown): unknown {
  if (!isError(error)) return error;
  const { command } = error as { command?: { args?: unknown } };
  if (command?.args) delete command.args;

  const { message, stack } = error;
  const reason = message.replace(QUOTED_PART, '$1').replace(QUOTED_TOKEN, 'the token');
  if (reason === message) return error;
  error.message = reason;
  error.stack = stack?.split(message).join(reason);
  delete error.cause;
  return error;
}

/** Whether `value` is an error, of this realm or, as those of `fetch` can be, of another. */
function isError(value: unknown): value is Error {
  return value instanceof Error || Object.prototype.toString.call(value) === '[object Error]';
}

/** `client`, whose commands fail with the reason of the store alone. */
export function hidingCommandsInErrors<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target);
      return typeof member === 'function' ? hidingCommandInErrors(member.bind(target)) : member;
    },
  });
}

/** `method`, whose promise is rejected with the reason of the store alone. A call with a callback is left as it is. */
export function hidingCommandInErrors<Args extends unknown[]>(
  method: (...args: Args) => unknown,
): (...args: Args) => unknown {
  return (...args) => {
    const result = method(...args);
    if (!(result instanceof Promise) || typeof args.at(-1) === 'function') return result;
    return result.catch((error: unknown) => {
      throw withoutCommand(error);
    });
  };
}
