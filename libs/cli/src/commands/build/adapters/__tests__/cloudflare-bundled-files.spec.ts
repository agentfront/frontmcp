import type { DeploymentTarget } from '../../../../config/frontmcp-config.types';
import { cloudflareAdapter } from '../cloudflare';

describe('cloudflare entry of a server with bundled files', () => {
  it.each<[string, DeploymentTarget | undefined]>([
    ['the default entry', undefined],
    ['an entry with sessions', { target: 'cloudflare', sessions: {} } as DeploymentTarget],
  ])('hands the files over before it imports the server: %s', (_case, deployment) => {
    const context = { bundledFilesModule: 'frontmcp-files.js', optionalPeers: ['@frontmcp/observability'] };
    const imports = cloudflareAdapter
      .getEntryTemplate('./main.js', deployment, context)
      .split('\n')
      .filter((line) => line.startsWith('import '));

    expect(imports.slice(0, 4)).toEqual([
      `import './serverless-setup.js';`,
      `import './frontmcp-files.js';`,
      `import * as optionalPeer0 from '@frontmcp/observability';`,
      `import './main.js';`,
    ]);
  });

  it('is the entry of today for a server that names no file', () => {
    expect(cloudflareAdapter.getEntryTemplate('./main.js', undefined, {})).toBe(
      cloudflareAdapter.getEntryTemplate('./main.js'),
    );
    expect(cloudflareAdapter.getEntryTemplate('./main.js')).not.toContain('frontmcp-files.js');
  });
});
