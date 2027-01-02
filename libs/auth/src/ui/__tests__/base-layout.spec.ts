/**
 * Base Layout Tests
 */
import { AUTH_PAGE_CSS } from '../auth-page-styles';
import {
  authLayout,
  baseLayout,
  BUILT_IN_AUTH_PAGE_CSP,
  builtInAuthPageHeaders,
  CDN,
  centeredCardLayout,
  createLayout,
  DEFAULT_THEME,
  escapeHtml,
  extraWideLayout,
  INLINE_AUTH_PAGE_CSP,
  wideLayout,
} from '../base-layout';

describe('escapeHtml', () => {
  it('should escape ampersand', () => {
    expect(escapeHtml('foo & bar')).toBe('foo &amp; bar');
  });

  it('should escape less than', () => {
    expect(escapeHtml('foo < bar')).toBe('foo &lt; bar');
  });

  it('should escape greater than', () => {
    expect(escapeHtml('foo > bar')).toBe('foo &gt; bar');
  });

  it('should escape double quotes', () => {
    expect(escapeHtml('foo "bar"')).toBe('foo &quot;bar&quot;');
  });

  it('should escape single quotes', () => {
    expect(escapeHtml("foo 'bar'")).toBe('foo &#39;bar&#39;');
  });

  it('should not escape forward slashes (not HTML special characters)', () => {
    expect(escapeHtml('foo / bar')).toBe('foo / bar');
  });

  it('should escape all HTML special characters together', () => {
    expect(escapeHtml('<script>alert("xss")</script>')).toBe('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
  });

  it('should handle empty string', () => {
    expect(escapeHtml('')).toBe('');
  });

  it('should handle string with no special characters', () => {
    expect(escapeHtml('hello world')).toBe('hello world');
  });

  it('should escape XSS attack vectors', () => {
    const attacks = [
      '<img src=x onerror=alert(1)>',
      '"><script>alert(1)</script>',
      "javascript:alert('xss')",
      '<svg onload=alert(1)>',
    ];

    for (const attack of attacks) {
      const escaped = escapeHtml(attack);
      expect(escaped).not.toContain('<');
      expect(escaped).not.toContain('>');
    }
  });
});

describe('CDN', () => {
  it('should have Tailwind CDN URL', () => {
    expect(CDN.tailwind).toBe('https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4');
  });

  it('should have Google Fonts configuration', () => {
    expect(CDN.fonts.preconnect).toContain('https://fonts.googleapis.com');
    expect(CDN.fonts.preconnect).toContain('https://fonts.gstatic.com');
    expect(CDN.fonts.stylesheet).toContain('fonts.googleapis.com');
  });
});

describe('DEFAULT_THEME', () => {
  it('should have color definitions', () => {
    expect(DEFAULT_THEME.colors).toBeDefined();
    expect(DEFAULT_THEME.colors?.primary).toBe('#3b82f6');
    expect(DEFAULT_THEME.colors?.['primary-dark']).toBe('#2563eb');
    expect(DEFAULT_THEME.colors?.secondary).toBe('#8b5cf6');
    expect(DEFAULT_THEME.colors?.accent).toBe('#06b6d4');
    expect(DEFAULT_THEME.colors?.success).toBe('#22c55e');
    expect(DEFAULT_THEME.colors?.warning).toBe('#f59e0b');
    expect(DEFAULT_THEME.colors?.danger).toBe('#ef4444');
  });

  it('should have font definitions', () => {
    expect(DEFAULT_THEME.fonts).toBeDefined();
    expect(DEFAULT_THEME.fonts?.sans).toContain('Inter');
  });
});

describe('baseLayout', () => {
  it('sends the form of a page once when its button is clicked twice', () => {
    expect(baseLayout('<form method="POST"></form>', { title: 'T' })).toMatch(
      /addEventListener\('submit'[\s\S]*preventDefault\(\)/,
    );
    expect(baseLayout('<p>No form</p>', { title: 'T' })).not.toContain('<script>');
  });

  it('should generate valid HTML document', () => {
    const html = baseLayout('<div>Content</div>', { title: 'Test Page' });

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<head>');
    expect(html).toContain('</head>');
    expect(html).toContain('<body');
    expect(html).toContain('</body>');
    expect(html).toContain('</html>');
  });

  it('should include title in head', () => {
    const html = baseLayout('<div>Content</div>', { title: 'My Page' });

    expect(html).toContain('<title>My Page - FrontMCP</title>');
  });

  it('should escape title for XSS protection', () => {
    const html = baseLayout('<div>Content</div>', { title: '<script>alert(1)</script>' });

    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('should include content in body', () => {
    const html = baseLayout('<div class="test">Hello World</div>', { title: 'Test' });

    expect(html).toContain('<div class="test">Hello World</div>');
  });

  it('should include Tailwind CSS with inlineStyles: false', () => {
    const html = baseLayout('<div>Content</div>', { title: 'Test', inlineStyles: false });

    expect(html).toContain(CDN.tailwind);
    expect(html).toContain('<style type="text/tailwindcss">');
    expect(html).toContain('@theme');
  });

  it('should exclude Tailwind CSS when includeTailwind is false', () => {
    const html = baseLayout('<div>Content</div>', { title: 'Test', inlineStyles: false, includeTailwind: false });

    expect(html).not.toContain(CDN.tailwind);
    expect(html).not.toContain('<style type="text/tailwindcss">');
  });

  it('should include Google Fonts with inlineStyles: false', () => {
    const html = baseLayout('<div>Content</div>', { title: 'Test', inlineStyles: false });

    expect(html).toContain('fonts.googleapis.com');
    expect(html).toContain('fonts.gstatic.com');
    expect(html).toContain('rel="preconnect"');
  });

  it('should exclude Google Fonts when includeFonts is false', () => {
    const html = baseLayout('<div>Content</div>', { title: 'Test', inlineStyles: false, includeFonts: false });

    expect(html).not.toContain('fonts.googleapis.com');
  });

  it('should include meta description when provided', () => {
    const html = baseLayout('<div>Content</div>', {
      title: 'Test',
      description: 'Test description',
    });

    expect(html).toContain('<meta name="description" content="Test description">');
  });

  it('should escape meta description', () => {
    const html = baseLayout('<div>Content</div>', {
      title: 'Test',
      description: '<script>alert("xss")</script>',
    });

    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toMatch(/<meta[^>]*content="[^"]*<script>/);
  });

  it('should apply custom body class', () => {
    const html = baseLayout('<div>Content</div>', {
      title: 'Test',
      bodyClass: 'custom-class bg-red-500',
    });

    expect(html).toContain('<body class="custom-class bg-red-500">');
  });

  it('should include headExtra content', () => {
    const html = baseLayout('<div>Content</div>', {
      title: 'Test',
      headExtra: '<script src="custom.js"></script>',
    });

    expect(html).toContain('<script src="custom.js"></script>');
  });

  it('should merge theme colors with defaults with inlineStyles: false', () => {
    const html = baseLayout('<div>Content</div>', {
      title: 'Test',
      inlineStyles: false,
      theme: {
        colors: {
          primary: '#ff0000',
        },
      },
    });

    expect(html).toContain('--color-primary: #ff0000');
    // Should still have other defaults
    expect(html).toContain(`--color-secondary: ${DEFAULT_THEME.colors?.secondary}`);
  });

  it('should include custom fonts in theme', () => {
    const html = baseLayout('<div>Content</div>', {
      title: 'Test',
      theme: {
        fonts: {
          sans: 'Roboto, sans-serif',
        },
      },
    });

    expect(html).toContain('--font-sans: Roboto, sans-serif');
  });

  it('should include customVars in theme', () => {
    const html = baseLayout('<div>Content</div>', {
      title: 'Test',
      theme: {
        customVars: '--custom-spacing: 16px;',
      },
    });

    expect(html).toContain('--custom-spacing: 16px;');
  });

  it('should include customCss outside theme', () => {
    const html = baseLayout('<div>Content</div>', {
      title: 'Test',
      theme: {
        customCss: '.custom-class { color: red; }',
      },
    });

    expect(html).toContain('.custom-class { color: red; }');
  });
});

describe('createLayout', () => {
  it('should create a layout function with default options', () => {
    const customLayout = createLayout({
      theme: {
        colors: {
          primary: '#ff6b6b',
        },
      },
    });

    const html = customLayout('<div>Content</div>', { title: 'Test' });

    expect(html).toContain('--color-primary: #ff6b6b');
  });

  it('should allow overriding default options', () => {
    const customLayout = createLayout({
      bodyClass: 'default-body-class',
    });

    const html = customLayout('<div>Content</div>', {
      title: 'Test',
      bodyClass: 'override-body-class',
    });

    expect(html).toContain('override-body-class');
    expect(html).not.toContain('default-body-class');
  });

  it('should deep merge themes', () => {
    const customLayout = createLayout({
      theme: {
        colors: {
          primary: '#default-primary',
          secondary: '#default-secondary',
        },
      },
    });

    const html = customLayout('<div>Content</div>', {
      title: 'Test',
      theme: {
        colors: {
          primary: '#override-primary',
        },
      },
    });

    expect(html).toContain('--color-primary: #override-primary');
    expect(html).toContain('--color-secondary: #default-secondary');
  });
});

describe('centeredCardLayout', () => {
  it('should wrap content in centered container', () => {
    const html = centeredCardLayout('<div>Card Content</div>', { title: 'Test' });

    expect(html).toContain('flex items-center justify-center');
    expect(html).toContain('max-w-md');
    expect(html).toContain('<div>Card Content</div>');
  });

  it('should apply gradient background', () => {
    const html = centeredCardLayout('<div>Card Content</div>', { title: 'Test' });

    expect(html).toContain('bg-gradient-to-br from-primary to-secondary');
  });
});

describe('wideLayout', () => {
  it('should wrap content in wide container', () => {
    const html = wideLayout('<div>Wide Content</div>', { title: 'Test' });

    expect(html).toContain('max-w-2xl');
    expect(html).toContain('<div>Wide Content</div>');
  });

  it('should include proper padding', () => {
    const html = wideLayout('<div>Wide Content</div>', { title: 'Test' });

    expect(html).toContain('py-8 px-4');
  });
});

describe('extraWideLayout', () => {
  it('should wrap content in extra wide container', () => {
    const html = extraWideLayout('<div>Extra Wide Content</div>', { title: 'Test' });

    expect(html).toContain('max-w-3xl');
    expect(html).toContain('<div>Extra Wide Content</div>');
  });

  it('should include proper padding', () => {
    const html = extraWideLayout('<div>Extra Wide Content</div>', { title: 'Test' });

    expect(html).toContain('py-8 px-4');
  });
});

describe('authLayout', () => {
  it('should be a function that wraps content', () => {
    expect(typeof authLayout).toBe('function');
  });

  it('should generate valid HTML', () => {
    const html = authLayout('<div>Auth Content</div>', { title: 'Login' });

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<div>Auth Content</div>');
    expect(html).toContain('Login - FrontMCP');
  });
});

/** The sources a CSP directive allows. */
function sourcesOf(csp: string, directive: string): string[] {
  const entry = csp.split('; ').find((part) => part.startsWith(`${directive} `));
  return entry ? entry.split(' ').slice(1) : [];
}

describe('builtInAuthPageHeaders (#263)', () => {
  it("sends the built-in pages' CSP, anti-framing, nosniff, referrer and no-store headers by default (#1493)", () => {
    expect(builtInAuthPageHeaders()).toEqual({
      'Content-Security-Policy': INLINE_AUTH_PAGE_CSP,
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Cache-Control': 'no-store',
    });
    expect(builtInAuthPageHeaders({ csp: true })['Content-Security-Policy']).toBe(INLINE_AUTH_PAGE_CSP);
  });

  it('allows nothing from a third party by default, which fits a page on the default baseLayout (#1493)', () => {
    const csp = builtInAuthPageHeaders()['Content-Security-Policy'];
    const html = baseLayout('<div class="bg-white">x</div>', { title: 'Custom' });

    expect(html).not.toMatch(/(src|href)="https?:\/\//);
    expect(csp).not.toMatch(/https?:\/\//);
  });

  it("sends the built-in pages' policy with csp: 'inline': no third-party script, style or font (#1480)", () => {
    const headers = builtInAuthPageHeaders({ csp: 'inline' });

    expect(headers['Content-Security-Policy']).toBe(INLINE_AUTH_PAGE_CSP);
    expect(INLINE_AUTH_PAGE_CSP).toContain("script-src 'self' 'unsafe-inline';");
    expect(INLINE_AUTH_PAGE_CSP).toContain("style-src 'self' 'unsafe-inline';");
    expect(INLINE_AUTH_PAGE_CSP).not.toContain('font-src');
    expect(INLINE_AUTH_PAGE_CSP).not.toMatch(/https?:\/\//);
    expect(INLINE_AUTH_PAGE_CSP).toContain("frame-ancestors 'none'");
    expect(headers['X-Frame-Options']).toBe('DENY');
  });

  it("with csp: 'cdn', allows what a baseLayout page with inlineStyles: false loads, as the default did up to 1.13 (#1493)", () => {
    const headers = builtInAuthPageHeaders({ csp: 'cdn' });
    const csp = headers['Content-Security-Policy'];
    const html = baseLayout('<div class="bg-white">x</div>', { title: 'Custom', inlineStyles: false });

    expect(csp).toBe(BUILT_IN_AUTH_PAGE_CSP);
    expect(html).toContain(CDN.tailwind);
    expect(sourcesOf(csp, 'script-src')).toContain(new URL(CDN.tailwind).origin);
    expect(sourcesOf(csp, 'style-src')).toContain(new URL(CDN.fonts.stylesheet).origin);
    expect(sourcesOf(csp, 'font-src')).toContain('https://fonts.gstatic.com');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Referrer-Policy']).toBe('same-origin');
  });

  it('leaves out the CSP for markup the server did not write', () => {
    const headers = builtInAuthPageHeaders({ csp: false });
    expect(headers['Content-Security-Policy']).toBeUndefined();
    expect(headers['X-Frame-Options']).toBe('DENY');
  });
});

describe('baseLayout inlineStyles (#1480)', () => {
  it('inlines the stylesheet and loads nothing from a third party', () => {
    const html = baseLayout('<div class="bg-white">x</div>', { title: 'Sign In', inlineStyles: true });

    expect(html).toContain(`<style>${AUTH_PAGE_CSS}</style>`);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<link');
    expect(html).not.toContain(CDN.tailwind);
    expect(html).not.toContain('fonts.googleapis.com');
  });

  it('inlines the stylesheet by default (#1493)', () => {
    const html = baseLayout('<div class="bg-white">x</div>', { title: 'Sign In' });

    expect(html).toBe(baseLayout('<div class="bg-white">x</div>', { title: 'Sign In', inlineStyles: true }));
    expect(html).toContain(`<style>${AUTH_PAGE_CSS}</style>`);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<link');
  });

  it('ignores includeTailwind and includeFonts on the default layout (#1493)', () => {
    const html = baseLayout('x', { title: 'Page', includeTailwind: true, includeFonts: true });

    expect(html).not.toContain(CDN.tailwind);
    expect(html).not.toContain(CDN.fonts.stylesheet);
  });

  it('styles every layout wrapper inline by default (#1493)', () => {
    for (const html of [
      authLayout('x', { title: 'Page' }),
      centeredCardLayout('x', { title: 'Page' }),
      wideLayout('x', { title: 'Page' }),
      extraWideLayout('x', { title: 'Page' }),
      createLayout({ theme: { colors: { primary: '#ff0000' } } })('x', { title: 'Page' }),
    ]) {
      expect(html).toContain(AUTH_PAGE_CSS);
      expect(html).not.toContain(CDN.tailwind);
    }
  });

  it("sets only the caller's theme over the stylesheet's defaults, and keeps its CSS as written", () => {
    const html = baseLayout('x', {
      title: 'Sign In',
      inlineStyles: true,
      theme: { colors: { primary: '#ff0000' }, fonts: { sans: 'Georgia, serif' }, customCss: '.brand{color:red}' },
    });

    expect(html).toContain(
      ':root{--color-primary: #ff0000;\n        --font-sans: Georgia, serif;}.brand{color:red}</style>',
    );
    expect(html).not.toContain('Inter');
    expect(AUTH_PAGE_CSS).toContain(`var(--color-primary, ${DEFAULT_THEME.colors?.primary})`);
    expect(AUTH_PAGE_CSS).toContain(`var(--color-secondary, ${DEFAULT_THEME.colors?.secondary})`);
  });

  it('loads the CDN with inlineStyles: false', () => {
    const html = baseLayout('x', { title: 'Page', inlineStyles: false });

    expect(html).toContain(`<script src="${CDN.tailwind}"></script>`);
    expect(html).toContain(CDN.fonts.stylesheet);
    expect(html).not.toContain(AUTH_PAGE_CSS);
  });
});
