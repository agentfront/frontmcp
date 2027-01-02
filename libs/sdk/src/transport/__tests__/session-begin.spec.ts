import { tellingOfBegin } from '../session-begin';

describe('tellingOfBegin', () => {
  const begun = async (method: string, handle: () => unknown = () => ({})) => {
    const onBegin = jest.fn();
    await Promise.resolve(tellingOfBegin(handle, onBegin)({ method } as never, {} as never)).catch(() => undefined);
    return onBegin.mock.calls.length > 0;
  };

  it('tells of an initialize that is answered, and not of one that is refused', async () => {
    expect(await begun('initialize')).toBe(true);
    expect(await begun('initialize', () => Promise.reject(new Error('refused')))).toBe(false);
  });

  it('tells of another request, also one that fails, and not of a notification', async () => {
    expect(await begun('tools/call', () => Promise.reject(new Error('failed')))).toBe(true);
    expect(await begun('notifications/cancelled')).toBe(false);
  });

  it('hands on the request, its context and the result', async () => {
    const handle = jest.fn(() => 'result');
    const request = { method: 'tools/list' } as never;
    const context = {} as never;
    await expect(tellingOfBegin(handle, jest.fn())(request, context)).resolves.toBe('result');
    expect(handle).toHaveBeenCalledWith(request, context);
  });
});
