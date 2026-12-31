/**
 * @jest-environment jsdom
 */
/**
 * The requests a widget sends an MCP Apps host use the spec's method names and params:
 * `ui/open-link`, `ui/update-model-context`, `ui/notifications/request-teardown` and the standard
 * MCP `notifications/message`; and the bridge hears the host's `ui/notifications/tool-cancelled`
 * and answers its `ui/resource-teardown`.
 */
import { createBridgeFrame, HOST_ORIGIN, type BridgeFrame } from './bridge-frame';

describe('bridge requests to an MCP Apps host', () => {
  let frame: BridgeFrame | undefined;

  afterEach(() => {
    frame?.destroy();
    frame = undefined;
  });

  async function connect(hostCapabilities: Record<string, unknown>): Promise<BridgeFrame> {
    const connected = createBridgeFrame();
    await connected.settle();
    await connected.answer('ui/initialize', { hostCapabilities, hostContext: {} });
    return connected;
  }

  it('opens a link with ui/open-link', async () => {
    frame = await connect({ openLinks: {} });

    void frame.bridge.openLink('https://example.com/docs');
    await frame.settle();

    expect(frame.requests('ui/open-link').map((request) => request.params)).toEqual([
      { url: 'https://example.com/docs' },
    ]);
  });

  it('still opens a link through a host that advertises the earlier openLink capability', async () => {
    frame = await connect({ openLink: true });

    void frame.bridge.openLink('https://example.com/docs');
    await frame.settle();

    expect(frame.requests('ui/open-link')).toHaveLength(1);
  });

  it('sends model context as ui/update-model-context content and structuredContent, merging updates', async () => {
    frame = await connect({ updateModelContext: { text: {} } });

    void frame.bridge.updateModelContext({ city: 'Oslo' });
    await frame.settle();
    void frame.bridge.updateModelContext({ unit: 'C' });
    await frame.settle();
    void frame.bridge.updateModelContext({ city: 'Bergen' }, false);
    await frame.settle();

    expect(frame.requests('ui/update-model-context').map((request) => request.params)).toEqual([
      { content: [{ type: 'text', text: '{"city":"Oslo"}' }], structuredContent: { city: 'Oslo' } },
      {
        content: [{ type: 'text', text: '{"city":"Oslo","unit":"C"}' }],
        structuredContent: { city: 'Oslo', unit: 'C' },
      },
      { content: [{ type: 'text', text: '{"city":"Bergen"}' }], structuredContent: { city: 'Bergen' } },
    ]);
  });

  it('sends text model context as a text block only', async () => {
    frame = await connect({ updateModelContext: { text: {} } });

    void frame.bridge.updateModelContext('The user picked Oslo');
    await frame.settle();

    expect(frame.requests('ui/update-model-context').map((request) => request.params)).toEqual([
      { content: [{ type: 'text', text: 'The user picked Oslo' }] },
    ]);
  });

  it('logs with a notifications/message notification at the MCP level', async () => {
    frame = await connect({ logging: {} });

    await frame.bridge.log('warn', 'Quota low', { remaining: 3 });
    await frame.bridge.log('info', 'Loaded');

    expect(frame.notifications('notifications/message').map((notification) => notification.params)).toEqual([
      { level: 'warning', data: { message: 'Quota low', data: { remaining: 3 } } },
      { level: 'info', data: 'Loaded' },
    ]);
  });

  it('asks the host to tear the widget down with a ui/notifications/request-teardown notification', async () => {
    frame = await connect({});

    await frame.bridge.requestClose();

    expect(frame.notifications('ui/notifications/request-teardown').map((message) => message.params)).toEqual([{}]);
    expect(frame.requests('ui/close')).toEqual([]);
  });

  it.each(['ui/notifications/tool-cancelled', 'ui/notifications/cancelled'])(
    'reports a %s notification as a tool:cancelled event with its reason',
    async (method) => {
      frame = await connect({});
      const reasons: unknown[] = [];
      frame.win.addEventListener('tool:cancelled', (event) => reasons.push((event as CustomEvent).detail));

      await frame.notify(method, { reason: 'user action' });

      expect(reasons).toEqual([{ reason: 'user action' }]);
    },
  );

  describe('ui/resource-teardown', () => {
    function teardownRequest(origin: string): void {
      const data = { jsonrpc: '2.0', id: 900, method: 'ui/resource-teardown', params: {} };
      frame?.win.dispatchEvent(new frame.win.MessageEvent('message', { data, origin, source: window }));
    }

    function teardownAnswers(): unknown[][] {
      return jest.mocked(window.postMessage).mock.calls.filter(([message]) => (message as { id?: number }).id === 900);
    }

    it('fires bridge:teardown, then answers the host with an empty result', async () => {
      frame = await connect({});
      const answeredBeforeCleanup: number[] = [];
      frame.win.addEventListener('bridge:teardown', () => answeredBeforeCleanup.push(teardownAnswers().length));

      teardownRequest(HOST_ORIGIN);

      expect(answeredBeforeCleanup).toEqual([0]);
      expect(teardownAnswers()).toEqual([[{ jsonrpc: '2.0', id: 900, result: {} }, HOST_ORIGIN]]);
    });

    it('ignores a teardown request from an origin it does not trust', async () => {
      frame = await connect({});
      const teardowns: Event[] = [];
      frame.win.addEventListener('bridge:teardown', (event) => teardowns.push(event));

      teardownRequest('https://other.example');

      expect(teardowns).toEqual([]);
      expect(teardownAnswers()).toEqual([]);
    });
  });

  it('sends a message as the user, in content blocks', async () => {
    frame = await connect({ message: { text: {} } });

    const sent = frame.bridge.sendMessage('I hold A1 and A3');
    await frame.settle();

    expect(frame.requests('ui/message').map((request) => request.params)).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'I hold A1 and A3' }] },
    ]);
    await frame.answer('ui/message', {});
    await expect(sent).resolves.toEqual({});
  });

  it('fails when the host does not deliver the message', async () => {
    frame = await connect({ message: { text: {} } });

    const refused = expect(frame.bridge.sendMessage('I hold A1')).rejects.toThrow('The host did not send the message');
    await frame.settle();
    await frame.answer('ui/message', { isError: true });

    await refused;
  });

  it('leaves a person the time to allow a tool call, a message and a link', async () => {
    frame = await connect({ serverTools: {}, message: { text: {} }, openLinks: {}, updateModelContext: { text: {} } });
    const setTimeoutSpy = jest.spyOn(frame.win, 'setTimeout');

    void frame.bridge.callTool('hold_seats', {});
    void frame.bridge.sendMessage('I hold A1');
    void frame.bridge.openLink('https://example.com');
    void frame.bridge.updateModelContext('A1');

    expect(setTimeoutSpy.mock.calls.map(([, delay]) => delay)).toEqual([300_000, 300_000, 300_000, 10_000]);
  });

  describe('in an older ChatGPT, which knows only window.openai', () => {
    async function connectToChatGpt(openai: Record<string, unknown>): Promise<BridgeFrame> {
      const connected = createBridgeFrame({
        beforeBridge: (win) => {
          (win as unknown as { openai: unknown }).openai = { callTool: () => Promise.resolve({}), ...openai };
        },
      });
      await connected.settle();
      await connected.fail('ui/initialize');
      return connected;
    }

    it('sends a message as a prompt', async () => {
      const sendFollowUpMessage = jest.fn().mockResolvedValue(undefined);
      frame = await connectToChatGpt({ sendFollowUpMessage });

      await frame.bridge.sendMessage('I hold A1 and A3');

      expect(sendFollowUpMessage).toHaveBeenCalledWith({ prompt: 'I hold A1 and A3' });
    });

    it('puts model context in the part of the widget state the model sees, and keeps the rest', async () => {
      const setWidgetState = jest.fn();
      frame = await connectToChatGpt({ setWidgetState, widgetState: { privateContent: { zoom: 2 } } });

      await frame.bridge.updateModelContext({ city: 'Oslo' });
      await frame.bridge.updateModelContext({ unit: 'C' });
      await frame.bridge.updateModelContext('The user picked Oslo');

      expect(setWidgetState.mock.calls).toEqual([
        [{ privateContent: { zoom: 2 }, modelContent: { city: 'Oslo' } }],
        [{ privateContent: { zoom: 2 }, modelContent: { city: 'Oslo', unit: 'C' } }],
        [{ privateContent: { zoom: 2 }, modelContent: 'The user picked Oslo' }],
      ]);
    });

    it.each([
      ['adds to an object', { city: 'Oslo' }, { city: 'Oslo', unit: 'C' }],
      ['replaces a text', 'The user picked Oslo', { unit: 'C' }],
      ['does not need anything', undefined, { unit: 'C' }],
    ])('%s the model was told before the page was loaded again', async (_case, before, after) => {
      const setWidgetState = jest.fn();
      frame = await connectToChatGpt({ setWidgetState, widgetState: { modelContent: before } });

      await frame.bridge.updateModelContext({ unit: 'C' });

      expect(setWidgetState).toHaveBeenCalledWith({ modelContent: after });
    });

    it('forgets what the model was told before the page was loaded again once it is replaced', async () => {
      const setWidgetState = jest.fn();
      frame = await connectToChatGpt({ setWidgetState, widgetState: { modelContent: { city: 'Oslo' } } });

      await frame.bridge.updateModelContext('The user picked nothing');
      await frame.bridge.updateModelContext({ unit: 'C' });

      expect(setWidgetState).toHaveBeenLastCalledWith({ modelContent: { unit: 'C' } });
    });

    it.each([
      ['answers with a failure', () => Promise.reject(new Error('State not saved'))],
      [
        'throws',
        () => {
          throw new Error('State not saved');
        },
      ],
    ])('fails when setWidgetState %s, and does not send that context again', async (_case, failOnce) => {
      const setWidgetState = jest.fn().mockImplementationOnce(failOnce);
      frame = await connectToChatGpt({ setWidgetState });

      await expect(frame.bridge.updateModelContext({ city: 'Oslo' })).rejects.toThrow('State not saved');
      await frame.bridge.updateModelContext({ unit: 'C' });

      expect(setWidgetState).toHaveBeenLastCalledWith({ modelContent: { unit: 'C' } });
    });

    const settleOrders = [
      ['first', 'second'],
      ['second', 'first'],
    ] as const;
    const outcomes = [
      { first: 'taken', second: 'taken', after: { city: 'Bergen', unit: 'C' } },
      { first: 'refused', second: 'taken', after: { city: 'Bergen', unit: 'C' } },
      { first: 'taken', second: 'refused', after: { city: 'Oslo', unit: 'C' } },
      { first: 'refused', second: 'refused', after: { zoom: 2, unit: 'C' } },
    ] as const;
    const cases = settleOrders.flatMap((order) => outcomes.map((outcome) => ({ ...outcome, order: order.join(', ') })));

    it.each(cases)(
      'goes on from the last context ChatGPT took: first $first, second $second, settled $order',
      async (outcome) => {
        const settle: Record<string, () => void> = {};
        const answerOf = (update: 'first' | 'second') =>
          new Promise<void>((resolve, reject) => {
            settle[update] = () => (outcome[update] === 'taken' ? resolve() : reject(new Error('State not saved')));
          });
        const setWidgetState = jest.fn();
        frame = await connectToChatGpt({ setWidgetState });
        const { bridge } = frame;
        await frame.bridge.updateModelContext({ zoom: 2 });

        setWidgetState.mockReturnValueOnce(answerOf('first')).mockReturnValueOnce(answerOf('second'));
        const updates = [{ city: 'Oslo' }, { city: 'Bergen' }].map((context) =>
          bridge.updateModelContext(context, false).catch(() => undefined),
        );
        for (const update of outcome.order.split(', ')) {
          settle[update]();
          await frame.settle();
        }
        await Promise.all(updates);
        await frame.bridge.updateModelContext({ unit: 'C' });

        expect(setWidgetState).toHaveBeenLastCalledWith({ modelContent: outcome.after });
      },
    );

    it('does not go back to an object that a text replaced, when that text is refused late', async () => {
      let refuse: () => void = () => undefined;
      const late = new Promise<void>((_resolve, reject) => (refuse = () => reject(new Error('Too late'))));
      const setWidgetState = jest.fn();
      frame = await connectToChatGpt({ setWidgetState });
      await frame.bridge.updateModelContext({ zoom: 2 });

      setWidgetState.mockReturnValueOnce(late);
      const refused = expect(frame.bridge.updateModelContext('Oslo')).rejects.toThrow('Too late');
      await frame.bridge.updateModelContext('Bergen');
      refuse();
      await refused;
      await frame.bridge.updateModelContext({ unit: 'C' });

      expect(setWidgetState).toHaveBeenLastCalledWith({ modelContent: { unit: 'C' } });
    });
  });

  it('opens http, https, mailto and relative links, and refuses any other scheme', async () => {
    frame = await connect({ openLinks: {} });

    const urls = ['http://example.com/', 'mailto:help@example.com', 'tel:+15550100', 'vscode://file/a.md', '/docs'];
    for (const url of urls) void frame.bridge.openLink(url);
    await expect(frame.bridge.openLink('javascript:alert(1)')).rejects.toThrow('openLink refuses javascript:');
    await frame.settle();

    expect(frame.requests('ui/open-link').map((request) => request.params?.['url'])).toEqual(urls);
  });

  it.each([
    ['billing server', 'frontmcp:widget@billing%20server:search'],
    [undefined, 'frontmcp:widget:search'],
  ])('keeps the widget state of server %s under %s', async (__mcpServerName, key) => {
    localStorage.clear();
    frame = createBridgeFrame({
      beforeBridge: (win) => Object.assign(win, { __mcpServerName, __mcpToolName: 'search' }),
    });
    await frame.settle();

    frame.bridge.setWidgetState({ page: 2 });

    expect(frame.win.localStorage.getItem(key)).toBe('{"page":2}');
  });

  it('sends none of the earlier method names', async () => {
    frame = await connect({ openLinks: {}, updateModelContext: { text: {} }, logging: {} });

    void frame.bridge.openLink('https://example.com');
    void frame.bridge.updateModelContext({ a: 1 });
    void frame.bridge.log('info', 'hi');
    await frame.settle();

    const methods = frame.posted.map((message) => message.method);
    expect(methods).not.toContain('ui/openLink');
    expect(methods).not.toContain('ui/updateModelContext');
    expect(methods).not.toContain('ui/log');
  });
});
