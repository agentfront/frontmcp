import { removedSessionOptions } from '../removed-session-options';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/main.ts';

function transform(source: string) {
  const { files, report } = runOnFiles(removedSessionOptions, { [FILE]: source });
  return { output: files[FILE], report };
}

describe('removed-session-options automatic fix (BC2-053)', () => {
  it('removes session and transport.sessionMode from the @FrontMcp config', () => {
    const before = [
      "import { FrontMcp } from '@frontmcp/sdk';",
      '',
      '@FrontMcp({',
      "  info: { name: 'demo', version: '1.0.0' },",
      '  apps: [],',
      '  // the pre-1.0 option',
      "  session: { sessionMode: 'stateless' },",
      "  transport: { sessionMode: 'stateless', protocol: 'legacy' },",
      '})',
      'export default class Server {}',
      '',
    ].join('\n');
    const after = [
      "import { FrontMcp } from '@frontmcp/sdk';",
      '',
      '@FrontMcp({',
      "  info: { name: 'demo', version: '1.0.0' },",
      '  apps: [],',
      "  transport: { protocol: 'legacy' },",
      '})',
      'export default class Server {}',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('removes the last property of a multi-line transport', () => {
    const before = [
      "import { FrontMcp as Server } from '@frontmcp/sdk';",
      '@Server({',
      '  apps: [],',
      '  transport: {',
      "    protocol: 'modern',",
      '    sessionMode: (issuer: string) => (issuer ? "stateful" : "stateless"),',
      '  },',
      '})',
      'class Main {}',
      '',
    ].join('\n');
    const after = [
      "import { FrontMcp as Server } from '@frontmcp/sdk';",
      '@Server({',
      '  apps: [],',
      '  transport: {',
      "    protocol: 'modern',",
      '  },',
      '})',
      'class Main {}',
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('removes quoted property names', () => {
    const before = [
      "import { FrontMcp } from '@frontmcp/sdk';",
      "@FrontMcp({ apps: [], 'session': {}, transport: { 'sessionMode': 'stateful' } })",
      'class Main {}',
      '',
    ].join('\n');
    const after = [
      "import { FrontMcp } from '@frontmcp/sdk';",
      '@FrontMcp({ apps: [], transport: { } })',
      'class Main {}',
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('removes the comma after a comment that follows the property', () => {
    const before = [
      "import { FrontMcp } from '@frontmcp/sdk';",
      'FrontMcp({ session: {} /* legacy */, apps: [] });',
      'FrontMcp({',
      '  session: {} // legacy',
      '  , apps: [],',
      '});',
      '',
    ].join('\n');
    const after = [
      "import { FrontMcp } from '@frontmcp/sdk';",
      'FrontMcp({ apps: [] });',
      'FrontMcp({ apps: [],',
      '});',
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('leaves other objects named session alone', () => {
    const before =
      "import { FrontMcp } from '@frontmcp/sdk';\nconst config = { session: { sessionMode: 'stateless' } };\n";

    expect(transform(before).report.changedFiles).toEqual([]);
  });
});
