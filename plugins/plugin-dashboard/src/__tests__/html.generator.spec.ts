// file: plugins/plugin-dashboard/src/__tests__/html.generator.spec.ts

import { runInNewContext } from 'node:vm';

import 'reflect-metadata';

import { dashboardPluginOptionsSchema } from '../dashboard.types';
import { generateDashboardHtml } from '../html/html.generator';

describe('generateDashboardHtml', () => {
  describe('inline dashboard (no entrypoint)', () => {
    it('should generate HTML with default options', () => {
      const options = dashboardPluginOptionsSchema.parse({});
      const html = generateDashboardHtml(options);

      expect(html).toContain('<!DOCTYPE html>');
      expect(html).toContain('<title>FrontMCP Dashboard</title>');
      expect(html).toContain('importmap');
      expect(html).toContain('https://esm.sh/react@19.3.1');
      expect(html).toContain('https://esm.sh/react-dom@19.3.1?external=react');
      expect(html).toContain('@xyflow/react');
      expect(html).toContain('dagre');
    });

    it('should include basePath in configuration', () => {
      const options = dashboardPluginOptionsSchema.parse({ basePath: '/admin' });
      const html = generateDashboardHtml(options);

      expect(html).toContain("basePath: '/admin'");
    });

    // GHSA-rgxj-434m-vxh3: the token gates the page; it is NOT embedded in it.
    // A URL token lands in access logs, Referer headers and browser history, and
    // the page's own MCP POSTs never carried it anyway.
    it('never puts the token in the page or the SSE URL', () => {
      const options = dashboardPluginOptionsSchema.parse({
        auth: { enabled: true, token: 'my-secret-token' },
      });
      const html = generateDashboardHtml(options);

      expect(html).not.toContain('my-secret-token');
      expect(html).not.toContain('token=');
    });

    it('should not include token in SSE URL when auth is disabled', () => {
      const options = dashboardPluginOptionsSchema.parse({
        auth: { enabled: false },
      });
      const html = generateDashboardHtml(options);

      expect(html).not.toContain('?token=');
    });

    it('should include XyFlow CSS link', () => {
      const options = dashboardPluginOptionsSchema.parse({});
      const html = generateDashboardHtml(options);

      expect(html).toContain('<link rel="stylesheet" href="https://esm.sh/@xyflow/react@13.1.0/dist/style.css"');
    });

    it('ranks its reset below the XyFlow layer, declared before the stylesheet', () => {
      const html = generateDashboardHtml(dashboardPluginOptionsSchema.parse({}));

      expect(html.indexOf('@layer reset, xyflow;')).toBeGreaterThan(-1);
      expect(html.indexOf('@layer reset, xyflow;')).toBeLessThan(html.indexOf('<link rel="stylesheet"'));
      expect(html).toMatch(/@layer reset \{\s*\* \{ margin: 0; padding: 0; box-sizing: border-box; \}\s*\}/);
      expect(html).not.toMatch(/<style>\s*\* \{/);
    });

    it('should include custom CDN URLs', () => {
      const options = dashboardPluginOptionsSchema.parse({
        cdn: {
          react: 'https://custom.cdn/react',
          reactDom: 'https://custom.cdn/react-dom',
        },
      });
      const html = generateDashboardHtml(options);

      expect(html).toContain('https://custom.cdn/react');
      expect(html).toContain('https://custom.cdn/react-dom');
    });

    it('should include inline styles', () => {
      const options = dashboardPluginOptionsSchema.parse({});
      const html = generateDashboardHtml(options);

      expect(html).toContain('<style>');
      expect(html).toContain('.loading');
      expect(html).toContain('.header');
      expect(html).toContain('.legend');
      expect(html).toContain('.custom-node');
    });

    it('should include node configuration for different types', () => {
      const options = dashboardPluginOptionsSchema.parse({});
      const html = generateDashboardHtml(options);

      expect(html).toContain('server:');
      expect(html).toContain('scope:');
      expect(html).toContain('tool:');
      expect(html).toContain('resource:');
      expect(html).toContain('prompt:');
    });

    it('reads the graph with a request to the MCP endpoint, and opens no event stream', () => {
      const options = dashboardPluginOptionsSchema.parse({});
      const html = generateDashboardHtml(options);

      expect(html).toContain('fetch(config.mcpPath');
      expect(html).toContain("callTool('dashboard.graph', {})");
      expect(html).not.toContain('EventSource');
    });

    it('should include DashboardApp React component', () => {
      const options = dashboardPluginOptionsSchema.parse({});
      const html = generateDashboardHtml(options);

      expect(html).toContain('function DashboardApp()');
      expect(html).toContain('ReactFlow');
      expect(html).toContain('Background');
      expect(html).toContain('Controls');
      expect(html).toContain('MiniMap');
    });

    it('should escape special characters in basePath', () => {
      const options = dashboardPluginOptionsSchema.parse({
        basePath: "/dashboard's<test>",
      });
      const html = generateDashboardHtml(options);

      // Should escape quotes and angle brackets
      expect(html).toContain("\\'");
      expect(html).toContain('\\x3c');
      expect(html).toContain('\\x3e');
    });

    it('cannot be XSS-ed through the token, because the token never reaches the page', () => {
      const options = dashboardPluginOptionsSchema.parse({
        auth: { enabled: true, token: "token's<script>" },
      });
      const html = generateDashboardHtml(options);

      expect(html).not.toContain("token's");
      expect(html).not.toContain('<script>alert');
    });
  });

  describe('external entrypoint', () => {
    it('should use external entrypoint when provided', () => {
      const options = dashboardPluginOptionsSchema.parse({
        cdn: {
          entrypoint: 'https://cdn.example.com/dashboard-ui.js',
        },
      });
      const html = generateDashboardHtml(options);

      expect(html).toContain('https://cdn.example.com/dashboard-ui.js');
      expect(html).toContain("import('https://cdn.example.com/dashboard-ui.js')");
      expect(html).toContain('mod.mount');
    });

    it('should include window config for external entrypoint', () => {
      const options = dashboardPluginOptionsSchema.parse({
        basePath: '/custom-dash',
        auth: { enabled: true, token: 'ext-token' },
        cdn: {
          entrypoint: 'https://cdn.example.com/ui.js',
        },
      });
      const html = generateDashboardHtml(options);

      expect(html).toContain('window.__FRONTMCP_DASHBOARD__');
      expect(html).toContain("basePath: '/custom-dash'");
      expect(html).not.toContain('ext-token');
    });

    it('should include error handling for external entrypoint', () => {
      const options = dashboardPluginOptionsSchema.parse({
        cdn: {
          entrypoint: 'https://cdn.example.com/ui.js',
        },
      });
      const html = generateDashboardHtml(options);

      expect(html).toContain('.catch(err =>');
      expect(html).toContain('Failed to load dashboard');
      expect(html).toContain('escapeHtml');
    });

    it('should include importmap in external entrypoint HTML', () => {
      const options = dashboardPluginOptionsSchema.parse({
        cdn: {
          entrypoint: 'https://cdn.example.com/ui.js',
        },
      });
      const html = generateDashboardHtml(options);

      expect(html).toContain('importmap');
      expect(html).toContain('"react"');
      expect(html).toContain('"react-dom"');
    });

    it('should escape external entrypoint URL', () => {
      const options = dashboardPluginOptionsSchema.parse({
        cdn: {
          entrypoint: "https://cdn.example.com/ui's<script>.js",
        },
      });
      const html = generateDashboardHtml(options);

      expect(html).toContain("ui\\'s\\x3cscript\\x3e.js");
    });
  });

  describe('SSE configuration of an external entrypoint', () => {
    const cdn = { entrypoint: 'https://cdn.example.com/ui.js' };

    it('should build correct SSE URL without token', () => {
      const options = dashboardPluginOptionsSchema.parse({
        basePath: '/dashboard',
        cdn,
      });
      const html = generateDashboardHtml(options);

      expect(html).toContain("sseUrl: '/dashboard/sse'");
    });

    it('builds the SSE URL without a token query parameter', () => {
      const options = dashboardPluginOptionsSchema.parse({
        basePath: '/dashboard',
        auth: { enabled: true, token: 'test-token' },
        cdn,
      });
      const html = generateDashboardHtml(options);

      expect(html).toContain("sseUrl: '/dashboard/sse'");
      expect(html).not.toContain('test-token');
    });
  });
});

describe('the address of the page', () => {
  const addressAfter = (href: string, options: Record<string, unknown> = {}) => {
    const html = generateDashboardHtml(dashboardPluginOptionsSchema.parse({ enabled: true, ...options }));
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
    let address = href;
    const history = {
      state: null,
      replaceState: (_state: unknown, _title: string, next: URL) => (address = next.href),
    };
    runInNewContext(script, { URL, location: { href }, history });
    return address;
  };

  it.each([
    ['the built-in page', {}],
    ['a page of its own bundle', { cdn: { entrypoint: 'https://cdn.example.com/ui.js' } }],
  ])('loses the token and keeps the rest, on %s', (_name, options) => {
    expect(addressAfter('http://localhost/dashboard?token=abc&tab=2#top', options)).toBe(
      'http://localhost/dashboard?tab=2#top',
    );
    expect(addressAfter('http://localhost/dashboard?tab=2', options)).toBe('http://localhost/dashboard?tab=2');
  });
});
