/**
 * The adapter for `window.openai` as ChatGPT documents it: functions and values of the object itself, without `canvas`.
 *
 * @jest-environment jsdom
 */
import { OpenAIAdapter } from '../openai.adapter';

function openAiWith(openai: Record<string, unknown>): OpenAIAdapter {
  Object.assign(window, { openai });
  return new OpenAIAdapter();
}

describe('OpenAIAdapter', () => {
  afterEach(() => {
    delete (window as { openai?: unknown }).openai;
    jest.restoreAllMocks();
  });

  it.each([
    ['callTool', { callTool: () => undefined }, true],
    ['canvas', { canvas: {} }, true],
    ['neither', { toolOutput: { a: 1 } }, false],
  ])('handles a page whose window.openai has %s: %#', (_label, openai, isHandled) => {
    expect(openAiWith(openai).canHandle()).toBe(isHandled);
  });

  it('does not handle a page without window.openai', () => {
    expect(new OpenAIAdapter().canHandle()).toBe(false);
  });

  it('sends each action to the function of ChatGPT', async () => {
    const openai = {
      callTool: jest.fn().mockResolvedValue({ result: 'held' }),
      sendFollowUpMessage: jest.fn().mockResolvedValue(undefined),
      openExternal: jest.fn(),
      requestDisplayMode: jest.fn().mockResolvedValue({ mode: 'inline' }),
      notifyIntrinsicHeight: jest.fn(),
      requestClose: jest.fn().mockResolvedValue(undefined),
    };
    const adapter = openAiWith(openai);
    await adapter.initialize();

    await expect(adapter.callTool('hold', { seat: 'A1' })).resolves.toEqual({ result: 'held' });
    await adapter.sendMessage('I hold A1');
    await adapter.openLink('https://example.com');
    await adapter.requestDisplayMode('fullscreen');
    await adapter.setSize({ height: 320 });
    await adapter.requestClose();

    expect(openai.callTool).toHaveBeenCalledWith('hold', { seat: 'A1' });
    expect(openai.sendFollowUpMessage).toHaveBeenCalledWith({ prompt: 'I hold A1' });
    expect(openai.openExternal).toHaveBeenCalledWith({ href: 'https://example.com' });
    expect(openai.requestDisplayMode).toHaveBeenCalledWith({ mode: 'fullscreen' });
    expect(openai.notifyIntrinsicHeight).toHaveBeenCalledWith(320);
    expect(openai.requestClose).toHaveBeenCalledTimes(1);
    expect(adapter.getDisplayMode()).toBe('inline');
  });

  it('opens a link itself where ChatGPT has no function for it', async () => {
    const opened = jest.spyOn(window, 'open').mockReturnValue(null);

    await openAiWith({ callTool: jest.fn() }).openLink('https://example.com');

    expect(opened).toHaveBeenCalledWith('https://example.com', '_blank', 'noopener,noreferrer');
  });

  it('takes the theme, the mode and the data, and follows their changes until it is disposed', async () => {
    const adapter = openAiWith({ callTool: jest.fn(), theme: 'dark', displayMode: 'pip', toolOutput: { temp: 18 } });
    await adapter.initialize();
    const atStart = [adapter.getTheme(), adapter.getDisplayMode(), adapter.getStructuredContent()];
    const results: unknown[] = [];
    const changes: unknown[] = [];
    adapter.onToolResult((result) => results.push(result));
    adapter.onContextChange((change) => changes.push(change));
    const tell = (globals: Record<string, unknown>) =>
      window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals } }));

    tell({ toolOutput: { temp: 21 } });
    tell({ theme: 'light' });
    adapter.dispose();
    tell({ toolOutput: { temp: 30 }, theme: 'dark' });

    expect(atStart).toEqual(['dark', 'pip', { temp: 18 }]);
    expect(results).toEqual([{ temp: 21 }]);
    expect(changes).toEqual([{ theme: 'light' }]);
    expect(adapter.getStructuredContent()).toEqual({ temp: 21 });
  });
});
