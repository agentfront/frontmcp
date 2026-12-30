/**
 * @jest-environment jsdom
 */
import { act, renderHook } from '@testing-library/react';
import { type ReactNode } from 'react';

import { McpBridgeProvider } from '../context';
import { useSendMessage, useUpdateModelContext } from '../tools';

const wrapper = ({ children }: { children: ReactNode }) => <McpBridgeProvider>{children}</McpBridgeProvider>;

describe('hooks that send something to the host', () => {
  const sendMessage = jest.fn();
  const updateModelContext = jest.fn();

  beforeEach(() => {
    sendMessage.mockReset().mockResolvedValue(undefined);
    updateModelContext.mockReset().mockResolvedValue(undefined);
    const nothing = () => () => undefined;
    (globalThis as Record<string, unknown>)['FrontMcpBridge'] = {
      initialized: true,
      callTool: () => Promise.resolve({}),
      onContextChange: nothing,
      onToolResult: nothing,
      sendMessage,
      updateModelContext,
    };
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)['FrontMcpBridge'];
  });

  it('useUpdateModelContext tells the model what the widget says', async () => {
    const { result } = renderHook(() => useUpdateModelContext(), { wrapper });

    await act(() => result.current[0]({ pickedSeats: ['A1'] }));
    await act(() => result.current[0]('Nothing is picked', false));

    expect(updateModelContext.mock.calls).toEqual([
      [{ pickedSeats: ['A1'] }, undefined],
      ['Nothing is picked', false],
    ]);
    expect(result.current[1]).toEqual({ loading: false, error: null, sent: true });
  });

  it('useUpdateModelContext gives the error of a host that can not take it', async () => {
    updateModelContext.mockRejectedValue(new Error('Model context update not supported'));
    const { result } = renderHook(() => useUpdateModelContext(), { wrapper });

    await act(() => result.current[0]({ pickedSeats: ['A1'] }));

    expect(result.current[1]).toMatchObject({ loading: false, sent: false });
    expect(result.current[1].error?.message).toBe('Model context update not supported');
  });

  it('useSendMessage sends a message to the chat', async () => {
    const { result } = renderHook(() => useSendMessage(), { wrapper });

    await act(() => result.current[0]('I hold A1'));

    expect(sendMessage).toHaveBeenCalledWith('I hold A1');
    expect(result.current[1]).toEqual({ loading: false, error: null, sent: true });
  });
});
