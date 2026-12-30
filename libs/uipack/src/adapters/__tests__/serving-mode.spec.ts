import { resolveServingMode } from '../serving-mode';

describe('resolveServingMode', () => {
  it.each(['openai', 'ext-apps', 'claude', 'cursor', 'codex', 'generic-mcp', 'unknown'])(
    "serves 'auto' to %s without a page in the result: a host loads the widget from its ui:// resource",
    (platformType) => {
      expect(resolveServingMode({ configuredMode: 'auto', platformType })).toMatchObject({
        supportsUI: true,
        effectiveMode: 'static',
      });
    },
  );

  it('keeps structuredContent for Codex, as for the generic MCP clients it was detected as before', () => {
    expect(resolveServingMode({ configuredMode: 'auto', platformType: 'codex' }).useStructuredContent).toBe(true);
  });

  it("keeps an explicit 'inline' for the OpenAI Apps SDK", () => {
    expect(resolveServingMode({ configuredMode: 'inline', platformType: 'openai' }).effectiveMode).toBe('inline');
  });

  it('answers Claude Code as the other Claude clients', () => {
    const claude = resolveServingMode({ configuredMode: 'auto', platformType: 'claude' });
    const claudeCode = resolveServingMode({ configuredMode: 'auto', platformType: 'claude-code' });
    expect(claudeCode.useStructuredContent).toBe(claude.useStructuredContent);
    expect(claudeCode.effectiveMode).toBe(claude.effectiveMode);
  });
});

describe("resolveServingMode: 'hybrid' (removed in 2.0, BC2-043)", () => {
  it.each(['openai', 'ext-apps', 'cursor', 'claude', 'claude-code', 'codex', 'generic-mcp', 'unknown'])(
    "serves a config that still says 'hybrid' as 'static' to %s",
    (platformType) => {
      const hybrid = resolveServingMode({ configuredMode: 'hybrid', platformType });
      const asStatic = resolveServingMode({ configuredMode: 'static', platformType });
      expect(hybrid).toMatchObject({
        mode: 'hybrid',
        supportsUI: true,
        effectiveMode: 'static',
        useStructuredContent: asStatic.useStructuredContent,
      });
    },
  );

  it('still serves Gemini no UI', () => {
    expect(resolveServingMode({ configuredMode: 'hybrid', platformType: 'gemini' })).toMatchObject({
      supportsUI: false,
      effectiveMode: null,
    });
  });
});
