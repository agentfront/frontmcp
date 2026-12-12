/**
 * A CommonJS Jest spec that imports `frontmcp` for its config helpers, with no transform for node_modules.
 * commander 15 is ESM-only: the library entry must not load it until a program is built.
 */

import os from 'os';
import path from 'path';

import { defineConfig, loadFrontMcpConfig } from 'frontmcp';

import { mkdtemp, rm, writeFile } from '@frontmcp/utils';

jest.mock('commander', () => {
  throw new Error('commander was loaded');
});

describe('frontmcp library entry in Jest (E2E)', () => {
  it('loads a config without loading the command-line parser', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'frontmcp-entry-'));
    try {
      await writeFile(
        path.join(dir, 'frontmcp.config.json'),
        JSON.stringify(defineConfig({ name: 'entry-server', deployments: [{ target: 'node' }] })),
      );

      const config = await loadFrontMcpConfig(dir);

      expect(config.name).toBe('entry-server');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
