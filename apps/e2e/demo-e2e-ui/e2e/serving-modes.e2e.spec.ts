/**
 * E2E Tests for Serving Modes
 *
 * Tests the different serving modes:
 * - static: Pre-rendered HTML, no server calls (widget served via resource URL)
 * - hybrid: removed in 2.0 (BC2-043); a config that still says it is served as 'static'
 * - auto: Auto-detected based on client (already covered in platform-detection.e2e.spec.ts)
 *
 * Platform support:
 * - Every UI-capable client (OpenAI, ext-apps, Cursor, Claude, Continue, Cody, generic, unknown)
 *   loads a static widget from its ui:// resource
 * - Gemini: no UI support
 *
 * Note: Static mode does not include UI in the response (_meta) because the widget
 * is pre-rendered at startup and served via a resource URL. The tool returns
 * JSON data which the platform uses to populate the pre-rendered widget.
 * hasToolUI() reads that resource from the tool's tools/list entry.
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Serving Modes E2E', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-ui/src/main.ts',
    project: 'demo-e2e-ui',
    publicMode: true,
  });

  test.describe('Static Serving Mode', () => {
    /**
     * Static mode returns JSON data only - the widget is pre-rendered and served
     * via resource URL. hasToolUI() is true: it reads the widget resource from the
     * tool's tools/list entry. No page is in the response.
     */
    test.describe('Supported Platforms', () => {
      test('OpenAI should return JSON data for static badge', async ({ server }) => {
        const client = await server.createClient({
          transport: 'streamable-http',
          clientInfo: { name: 'ChatGPT', version: '1.0.0' },
        });

        const result = await client.tools.call('static-badge', {
          label: 'Status',
          value: 'Active',
          color: 'green',
        });

        expect(result).toBeSuccessful();
        // Static mode: the widget is served from its ui:// resource, not in the response
        expect(result.hasToolUI()).toBe(true);
        expect(result).toNotHaveMetaKey('ui/html');
        const json = result.json<{ label: string; value: string; color: string }>();
        expect(json.label).toBe('Status');
        expect(json.value).toBe('Active');
        expect(json.color).toBe('green');

        await client.disconnect();
      });

      test('Cursor should return JSON data for static badge', async ({ server }) => {
        const client = await server.createClient({
          transport: 'streamable-http',
          clientInfo: { name: 'Cursor', version: '1.0.0' },
        });

        const result = await client.tools.call('static-badge', {
          label: 'Build',
          value: 'Passing',
          color: 'blue',
        });

        expect(result).toBeSuccessful();
        expect(result.hasToolUI()).toBe(true);
        expect(result).toNotHaveMetaKey('ui/html');
        const json = result.json<{ label: string; value: string; color: string }>();
        expect(json.label).toBe('Build');
        expect(json.value).toBe('Passing');
        expect(json.color).toBe('blue');

        await client.disconnect();
      });

      test('ext-apps should return JSON data for static badge', async ({ server }) => {
        const client = await server.createClient({
          transport: 'streamable-http',
          clientInfo: { name: 'openai-ext-apps', version: '1.0.0' },
        });

        const result = await client.tools.call('static-badge', {
          label: 'Version',
          value: '2.0.0',
          color: 'yellow',
        });

        expect(result).toBeSuccessful();
        expect(result.hasToolUI()).toBe(true);
        expect(result).toNotHaveMetaKey('ui/html');
        const json = result.json<{ label: string; value: string; color: string }>();
        expect(json.label).toBe('Version');
        expect(json.value).toBe('2.0.0');
        expect(json.color).toBe('yellow');

        await client.disconnect();
      });
    });

    test.describe('Other clients (the data, no page in the result)', () => {
      test('Claude should skip UI for static mode tool', async ({ server }) => {
        const client = await server.createClient({
          transport: 'streamable-http',
          clientInfo: { name: 'Claude Desktop', version: '1.0.0' },
        });

        const result = await client.tools.call('static-badge', {
          label: 'Test',
          value: 'Value',
          color: 'red',
        });

        expect(result).toBeSuccessful();
        // No page in the result: Claude loads the widget from its ui:// resource
        const json = result.json<{ label: string; value: string }>();
        expect(json.label).toBe('Test');
        expect(json.value).toBe('Value');

        await client.disconnect();
      });

      test('Continue should skip UI for static mode tool', async ({ server }) => {
        const client = await server.createClient({
          transport: 'streamable-http',
          clientInfo: { name: 'Continue', version: '1.0.0' },
        });

        const result = await client.tools.call('static-badge', {
          label: 'Continue',
          value: 'Test',
        });

        expect(result).toBeSuccessful();
        const json = result.json<{ label: string; value: string }>();
        expect(json.label).toBe('Continue');
        expect(json.value).toBe('Test');

        await client.disconnect();
      });

      test('Cody should skip UI for static mode tool', async ({ server }) => {
        const client = await server.createClient({
          transport: 'streamable-http',
          clientInfo: { name: 'Sourcegraph Cody', version: '1.0.0' },
        });

        const result = await client.tools.call('static-badge', {
          label: 'Cody',
          value: 'Test',
        });

        expect(result).toBeSuccessful();
        const json = result.json<{ label: string; value: string }>();
        expect(json.label).toBe('Cody');
        expect(json.value).toBe('Test');

        await client.disconnect();
      });

      test('Unknown client should return JSON only for static mode tool', async ({ server }) => {
        const client = await server.createClient({
          transport: 'streamable-http',
          clientInfo: { name: 'UnknownClient', version: '1.0.0' },
        });

        const result = await client.tools.call('static-badge', {
          label: 'Unknown',
          value: 'Client',
        });

        expect(result).toBeSuccessful();
        const json = result.json<{ label: string; value: string }>();
        expect(json.label).toBe('Unknown');
        expect(json.value).toBe('Client');

        await client.disconnect();
      });
    });

    test.describe('Color Variants', () => {
      const colors = ['green', 'blue', 'red', 'yellow', 'gray'] as const;

      for (const color of colors) {
        test(`should render ${color} badge correctly`, async ({ server }) => {
          const client = await server.createClient({
            transport: 'streamable-http',
            clientInfo: { name: 'ChatGPT', version: '1.0.0' },
          });

          const result = await client.tools.call('static-badge', {
            label: 'Color',
            value: color,
            color,
          });

          expect(result).toBeSuccessful();
          const json = result.json<{ color: string }>();
          expect(json.color).toBe(color);

          await client.disconnect();
        });
      }
    });
  });

  test.describe("Removed 'hybrid' (BC2-043): served as 'static'", () => {
    /** The 1.x keys a 'hybrid' result carried; 2.0 sends none of them. */
    const HYBRID_KEYS = ['ui/component', 'ui/type', 'ui/mimeType'] as const;

    const uiClients = [
      { name: 'ChatGPT', version: '1.0.0' },
      { name: 'Cursor', version: '1.0.0' },
      { name: 'openai-ext-apps', version: '1.0.0' },
      // Got no UI at all for 'hybrid' in 1.x
      { name: 'Claude Desktop', version: '1.0.0' },
      { name: 'Continue', version: '1.0.0' },
      { name: 'mcp-client', version: '1.0.0' },
      { name: 'RandomClient', version: '0.1.0' },
    ];

    for (const clientInfo of uiClients) {
      test(`${clientInfo.name} gets the widget from its ui:// resource, with no ui/component`, async ({ server }) => {
        const client = await server.createClient({ transport: 'streamable-http', clientInfo });

        const result = await client.tools.call('hybrid-status', {
          serviceName: `${clientInfo.name} Service`,
          status: 'healthy',
          uptime: 99.95,
        });

        expect(result).toBeSuccessful();
        expect(result.hasToolUI()).toBe(true);
        expect(result).toNotHaveMetaKey('ui/html');
        for (const key of HYBRID_KEYS) expect(result).toNotHaveMetaKey(key);
        const json = result.json<{ serviceName: string; status: string; isHealthy: boolean }>();
        expect(json.serviceName).toBe(`${clientInfo.name} Service`);
        expect(json.status).toBe('healthy');
        expect(json.isHealthy).toBe(true);

        await client.disconnect();
      });
    }

    test('lists the widget resource and serves the page compiled at startup, as for static', async ({ server }) => {
      const client = await server.createClient({
        transport: 'streamable-http',
        clientInfo: { name: 'Claude Desktop', version: '1.0.0' },
      });

      const tools = await client.tools.list();
      const uiMeta = tools.find((tool) => tool.name === 'hybrid-status')?._meta?.['ui'] as
        | Record<string, unknown>
        | undefined;
      expect(uiMeta?.['resourceUri']).toBe('ui://widget/hybrid-status.html');

      const resource = await client.resources.read('ui://widget/hybrid-status.html');
      expect(resource).toBeSuccessful();
      expect(resource.text()).toContain('Last Check');

      await client.disconnect();
    });

    test('logs one startup warning for the tool, naming BC2-043', async ({ server }) => {
      const warning =
        "Tool \"hybrid-status\": `ui.servingMode: 'hybrid'` was removed in FrontMCP 2.0 and is served as 'static'";
      const deadline = Date.now() + 5000;
      while (!server.getLogs().join('\n').includes(warning) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const logs = server.getLogs().join('\n');

      expect(logs.split(warning).length - 1).toBe(1);
      expect(logs).toContain('BREAKING_CHANGES.v2.md#bc2-043-servingmode-hybrid-is-removed');
    });

    test('Gemini still gets the data only, no page and no ui/component', async ({ server }) => {
      const client = await server.createClient({
        transport: 'streamable-http',
        clientInfo: { name: 'Gemini', version: '1.0.0' },
      });

      const result = await client.tools.call('hybrid-status', {
        serviceName: 'Gemini Service',
        status: 'down',
      });

      expect(result).toBeSuccessful();
      expect(result).toNotHaveMetaKey('ui/html');
      for (const key of HYBRID_KEYS) expect(result).toNotHaveMetaKey(key);
      const json = result.json<{ serviceName: string; status: string }>();
      expect(json.serviceName).toBe('Gemini Service');
      expect(json.status).toBe('down');

      await client.disconnect();
    });

    test.describe('Status Variants', () => {
      const statuses = [
        { status: 'healthy', color: 'green', isHealthy: true },
        { status: 'degraded', color: 'yellow', isHealthy: false },
        { status: 'down', color: 'red', isHealthy: false },
      ] as const;

      for (const { status, color, isHealthy } of statuses) {
        test(`should render ${status} status with ${color} color`, async ({ server }) => {
          const client = await server.createClient({
            transport: 'streamable-http',
            clientInfo: { name: 'ChatGPT', version: '1.0.0' },
          });

          const result = await client.tools.call('hybrid-status', {
            serviceName: `Test ${status}`,
            status,
          });

          expect(result).toBeSuccessful();
          const json = result.json<{ statusColor: string; isHealthy: boolean }>();
          expect(json.statusColor).toBe(color);
          expect(json.isHealthy).toBe(isHealthy);

          await client.disconnect();
        });
      }
    });
  });

  test.describe('Cross-Platform Data Consistency', () => {
    test('static badge should return same data across all platforms', async ({ server }) => {
      const platforms = [
        { name: 'ChatGPT', version: '1.0.0' },
        { name: 'Claude Desktop', version: '1.0.0' },
        { name: 'Cursor', version: '1.0.0' },
        { name: 'Continue', version: '1.0.0' },
        { name: 'UnknownClient', version: '1.0.0' },
      ];

      for (const platform of platforms) {
        const client = await server.createClient({
          transport: 'streamable-http',
          clientInfo: platform,
        });

        const result = await client.tools.call('static-badge', {
          label: 'Test',
          value: 'Consistency',
          color: 'blue',
        });

        expect(result).toBeSuccessful();
        const json = result.json<{ label: string; value: string; color: string }>();
        expect(json.label).toBe('Test');
        expect(json.value).toBe('Consistency');
        expect(json.color).toBe('blue');

        await client.disconnect();
      }
    });

    test('hybrid status should return same data across all platforms', async ({ server }) => {
      const platforms = [
        { name: 'ChatGPT', version: '1.0.0' },
        { name: 'Claude Desktop', version: '1.0.0' },
        { name: 'Cursor', version: '1.0.0' },
        { name: 'mcp-client', version: '1.0.0' },
      ];

      for (const platform of platforms) {
        const client = await server.createClient({
          transport: 'streamable-http',
          clientInfo: platform,
        });

        const result = await client.tools.call('hybrid-status', {
          serviceName: 'Consistent Service',
          status: 'healthy',
          uptime: 99.99,
        });

        expect(result).toBeSuccessful();
        const json = result.json<{ serviceName: string; status: string; uptime: number; isHealthy: boolean }>();
        expect(json.serviceName).toBe('Consistent Service');
        expect(json.status).toBe('healthy');
        expect(json.uptime).toBe(99.99);
        expect(json.isHealthy).toBe(true);

        await client.disconnect();
      }
    });
  });

  test.describe('Default Values', () => {
    test('static badge should use default gray color', async ({ server }) => {
      const client = await server.createClient({
        transport: 'streamable-http',
        clientInfo: { name: 'ChatGPT', version: '1.0.0' },
      });

      const result = await client.tools.call('static-badge', {
        label: 'Default',
        value: 'Color',
        // No color specified
      });

      expect(result).toBeSuccessful();
      const json = result.json<{ color: string }>();
      expect(json.color).toBe('gray');

      await client.disconnect();
    });

    test('hybrid status should use default uptime', async ({ server }) => {
      const client = await server.createClient({
        transport: 'streamable-http',
        clientInfo: { name: 'ChatGPT', version: '1.0.0' },
      });

      const result = await client.tools.call('hybrid-status', {
        serviceName: 'Default Uptime',
        status: 'healthy',
        // No uptime specified
      });

      expect(result).toBeSuccessful();
      const json = result.json<{ uptime: number }>();
      expect(json.uptime).toBe(99.9);

      await client.disconnect();
    });
  });
});
