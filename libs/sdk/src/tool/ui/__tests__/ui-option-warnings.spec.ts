import { describeIgnoredUiOptions } from '../ui-option-warnings';

describe('describeIgnoredUiOptions (#645)', () => {
  it('returns nothing without a ui config or with only working options', () => {
    expect(describeIgnoredUiOptions('t', undefined)).toEqual([]);
    expect(describeIgnoredUiOptions('t', { template: 'x', servingMode: 'static', csp: {} })).toEqual([]);
    expect(describeIgnoredUiOptions('t', { servingMode: 'inline' })).toEqual([]);
  });

  it('says nothing about the rendering options, bundlingMode and htmlResponsePrefix, which take effect', () => {
    expect(
      describeIgnoredUiOptions('weather', {
        uiType: 'html',
        hydrate: true,
        contentSecurity: {},
        bundlingMode: 'static',
        htmlResponsePrefix: 'Widget',
      }),
    ).toEqual([]);
  });

  it('says nothing about the URL serving modes and their options, which serve the widget from a URL', () => {
    expect(describeIgnoredUiOptions('weather', { servingMode: 'direct-url', directPath: '/widgets/weather' })).toEqual(
      [],
    );
    expect(
      describeIgnoredUiOptions('weather', {
        servingMode: 'custom-url',
        customWidgetUrl: 'https://cdn.example.com/weather.html',
      }),
    ).toEqual([]);
  });

  it('says nothing about the options sent to the host', () => {
    expect(
      describeIgnoredUiOptions('weather', {
        widgetDescription: 'd',
        widgetAccessible: true,
        displayMode: 'fullscreen',
        prefersBorder: true,
        sandboxDomain: 'https://weather.example',
      }),
    ).toEqual([]);
  });

  it("says a removed 'hybrid' (BC2-043) is served as 'static', once for the tool", () => {
    const messages = describeIgnoredUiOptions('t', { servingMode: 'hybrid' });
    expect(messages).toEqual([
      expect.stringMatching(
        /^Tool "t": `ui.servingMode: 'hybrid'` was removed in FrontMCP 2.0 and is served as 'static'/,
      ),
    ]);
    expect(messages[0]).toContain(
      'BC2-043: https://github.com/agentfront/frontmcp/blob/main/BREAKING_CHANGES.v2.md#bc2-043-servingmode-hybrid-is-removed',
    );
    expect(messages[0]).not.toContain('{ type, hash, toolName }');
  });

  it('names each ui.csp origin the widget page cannot list (#681)', () => {
    const messages = describeIgnoredUiOptions('live', {
      csp: {
        connectDomains: ['wss://live.example.com', 'ftp://files.example.com', 'http://localhost:4000'],
        resourceDomains: ['cdn.example.com', 42],
      },
    });

    expect(messages).toEqual([
      expect.stringContaining('`ui.csp.connectDomains` origin "ftp://files.example.com"'),
      expect.stringContaining('`ui.csp.resourceDomains` origin "cdn.example.com"'),
      expect.stringContaining('`ui.csp.resourceDomains` origin 42'),
    ]);
    expect(messages[0]).toContain('Tool "live"');
  });

  it('accepts a csp without domain lists', () => {
    expect(describeIgnoredUiOptions('t', { csp: { connectDomains: 'https://x.example.com' } })).toEqual([]);
    expect(describeIgnoredUiOptions('t', { csp: null })).toEqual([]);
  });
});
