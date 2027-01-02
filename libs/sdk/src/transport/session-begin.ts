/**
 * `handle`, which calls `onBegin` once its session has begun: when its `initialize` was answered, or another request
 * came. A session whose `initialize` was refused, or whose client left before it, never began, and nothing ends with it.
 */
export function tellingOfBegin(
  handle: (request: never, context: never) => unknown,
  onBegin: () => void,
): (request: never, context: never) => Promise<unknown> {
  return async (request, context) => {
    const { method } = request as { method: string };
    const isInitialize = method === 'initialize';
    if (!isInitialize && !method.startsWith('notifications/')) onBegin();
    const result = await handle(request, context);
    if (isInitialize) onBegin();
    return result;
  };
}
