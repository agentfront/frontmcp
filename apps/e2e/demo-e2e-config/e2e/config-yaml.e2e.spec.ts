/**
 * E2E tests for ConfigPlugin's `loadYaml` on js-yaml 5 (#1911): config.yml loads as it did on js-yaml 4, with `<<`
 * merge keys merged and timestamps as dates, and an empty config.yml starts the server with no values.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from '@frontmcp/testing';

const textOf = (result: { raw: { content?: Array<{ type: string; text?: string }> } }): string =>
  result.raw.content?.find((part) => part.type === 'text')?.text ?? '';

test.describe('config.yml with merge keys and a timestamp', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-config/src/yaml.main.ts',
    project: 'demo-e2e-config',
    publicMode: true,
  });

  test('serves merged values and a date', async ({ mcp }) => {
    const result = await mcp.tools.call('get-yaml-config', {});

    expect(result).toBeSuccessful();
    expect(JSON.parse(textOf(result))).toEqual({
      'primary.host': { value: 'db.internal', type: 'string' },
      'primary.port': { value: 5432, type: 'number' },
      'replica.host': { value: 'replica.internal', type: 'string' },
      'replica.port': { value: 5432, type: 'number' },
      releasedOn: { value: '2026-05-01T00:00:00.000Z', type: 'date' },
    });
  });
});

const emptyConfigDir = mkdtempSync(join(tmpdir(), 'frontmcp-e2e-config-yaml-'));
writeFileSync(join(emptyConfigDir, 'config.yml'), '# settings come later\n');

test.describe('an empty config.yml', () => {
  test.use({
    server: 'apps/e2e/demo-e2e-config/src/yaml.main.ts',
    project: 'demo-e2e-config',
    publicMode: true,
    env: { CONFIG_E2E_YAML_DIR: emptyConfigDir },
  });

  test.afterAll(() => rmSync(emptyConfigDir, { recursive: true, force: true }));

  test('starts the server with no values', async ({ mcp }) => {
    const result = await mcp.tools.call('get-yaml-config', {});

    expect(result).toBeSuccessful();
    expect(Object.values(JSON.parse(textOf(result)))).toEqual(Array(5).fill({ type: 'undefined' }));
  });
});
