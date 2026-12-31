import { expect, test } from '@frontmcp/testing';

jest.setTimeout(500);

const LONGER_THAN_CONFIGURED = 700;
const OWN_LIMIT = 60_000;
const pause = () => new Promise((resolve) => setTimeout(resolve, LONGER_THAN_CONFIGURED));

test.describe('a test with a time limit of its own', () => {
  test.use({ server: 'apps/e2e/demo-e2e-testing/src/main.ts', project: 'demo-e2e-testing', port: 0, publicMode: true });

  test(
    'may take longer than the limit of the configuration',
    async ({ mcp }) => {
      await pause();
      expect(await mcp.tools.call('process-info', {})).toBeSuccessful();
    },
    OWN_LIMIT,
  );

  test.each([['first'], ['second']])(
    'may do so for each row (%s)',
    async ({ mcp }, row) => {
      await pause();
      expect(row).toMatch(/first|second/);
      expect(mcp.isConnected()).toBe(true);
    },
    OWN_LIMIT,
  );
});
