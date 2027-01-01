/**
 * E2E: a capability whose feature flag is off is refused when named directly, not only hidden
 * from its listing (GHSA-gf7p-j3hr-h5h4).
 *
 * - `flags://hidden-report` (resource) and `flags://hidden-report/{reportId}` (template) sit
 *   behind `flag-for-hidden-resource`, which is off
 * - `flag-report` (prompt) sits behind `flag-for-prompt`, which is off
 * - `flags://status` (resource) sits behind `flag-for-resource`, which is on
 */
import { expect, test } from '@frontmcp/testing';

test.describe('Feature Flags Direct Access E2E (GHSA-gf7p-j3hr-h5h4)', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-feature-flags/src/main.ts',
    project: 'demo-e2e-feature-flags',
    publicMode: true,
  });

  test.describe('Disabled resource', () => {
    test('is hidden from resources/list', async ({ mcp }) => {
      const resources = await mcp.resources.list();

      expect(resources).not.toContainResource('flags://hidden-report');
    });

    test('is refused on resources/read', async ({ mcp }) => {
      const content = await mcp.resources.read('flags://hidden-report');

      expect(content).toBeError();
      expect(content.error?.message).toContain('disabled by feature flag');
      expect(JSON.stringify(content.raw ?? {})).not.toContain('leaked');
    });

    test('carries a remedy that names the flag in data.remedy', async ({ mcp }) => {
      const content = await mcp.resources.read('flags://hidden-report');

      expect(content.error?.data).toMatchObject({
        code: 'FEATURE_FLAG_DISABLED',
        remedy: { say: 'Turn on the feature flag "flag-for-hidden-resource" to use this resource.' },
      });
    });
  });

  test.describe('Disabled resource template', () => {
    test('is hidden from resources/templates/list', async ({ mcp }) => {
      const templates = await mcp.resources.listTemplates();

      expect(templates.map((template) => template.name)).not.toContain('hidden-report-by-id');
    });

    test('is refused on resources/read of a URI it matches', async ({ mcp }) => {
      const content = await mcp.resources.read('flags://hidden-report/42');

      expect(content).toBeError();
      expect(content.error?.message).toContain('disabled by feature flag');
      expect(JSON.stringify(content.raw ?? {})).not.toContain('leaked');
    });
  });

  test.describe('Disabled prompt', () => {
    test('is refused on prompts/get', async ({ mcp }) => {
      const result = await mcp.prompts.get('flag-report', {});

      expect(result.isError).toBe(true);
      expect(result.error?.message).toContain('disabled by feature flag');
      expect(result.error?.data).toMatchObject({
        remedy: { say: 'Turn on the feature flag "flag-for-prompt" to use this prompt.' },
      });
    });
  });

  test.describe('Enabled resource', () => {
    test('is still readable', async ({ mcp }) => {
      const content = await mcp.resources.read('flags://status');

      expect(content).toBeSuccessful();
      expect(content).toHaveTextContent('accessible');
    });

    test('is subscribed to', async ({ mcp }) => {
      const answer = await mcp.raw.request({
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/subscribe',
        params: { uri: 'flags://status' },
      });

      expect(answer.error).toBeUndefined();
    });
  });

  test.describe('Subscription to a disabled resource', () => {
    for (const uri of ['flags://hidden-report', 'flags://hidden-report/42']) {
      test(`answers FEATURE_FLAG_DISABLED for ${uri}`, async ({ mcp }) => {
        const answer = await mcp.raw.request({
          jsonrpc: '2.0',
          id: 1,
          method: 'resources/subscribe',
          params: { uri },
        });

        expect(answer.error?.data).toMatchObject({ code: 'FEATURE_FLAG_DISABLED' });
      });
    }
  });

  test.describe('The page of a tool', () => {
    test('is read while the flag of its tool is on', async ({ mcp }) => {
      const content = await mcp.resources.read('ui://widget/usage-chart.html');

      expect(content).toBeSuccessful();
      expect(JSON.stringify(content.raw)).toContain('usage-chart');
    });

    test('is not found while the flag is off, as the page of an unknown tool', async ({ mcp }) => {
      const flagged = await mcp.resources.read('ui://widget/forecast-chart.html');
      const unknown = await mcp.resources.read('ui://widget/unknown-chart.html');

      expect(flagged.error?.data).toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
      expect(unknown.error?.data).toMatchObject({ code: 'RESOURCE_NOT_FOUND' });
    });

    test('has no route while the flag is off', async ({ server }) => {
      const response = await fetch(`${server.info.baseUrl}/widgets/forecast-chart`);

      expect(response.status).toBe(404);
    });
  });
});
