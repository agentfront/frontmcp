import { reopenEndedSessions } from '../reopen-ended-sessions';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/main.ts';

function transform(source: string) {
  const { files, report } = runOnFiles(reopenEndedSessions, { [FILE]: source });
  return { output: files[FILE], report };
}

describe('reopen-ended-sessions automatic fix (BC2-157)', () => {
  it('removes auth.reopenEndedSessions from the @FrontMcp config', () => {
    const before = [
      "import { FrontMcp } from '@frontmcp/sdk';",
      '',
      '@FrontMcp({',
      "  info: { name: 'demo', version: '1.0.0' },",
      '  apps: [],',
      '  auth: {',
      "    mode: 'public',",
      '    // the 1.15 opt-in',
      '    reopenEndedSessions: false,',
      '    sessionTtl: 3600,',
      '  },',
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
      '  auth: {',
      "    mode: 'public',",
      '    sessionTtl: 3600,',
      '  },',
      '})',
      'export default class Server {}',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('removes it from an aliased @App auth on one line', () => {
    const before = [
      "import { App as Application } from '@frontmcp/sdk';",
      "@Application({ name: 'billing', auth: { mode: 'public', reopenEndedSessions: true } })",
      'class Billing {}',
      '',
    ].join('\n');

    expect(transform(before).output).toBe(
      [
        "import { App as Application } from '@frontmcp/sdk';",
        "@Application({ name: 'billing', auth: { mode: 'public' } })",
        'class Billing {}',
        '',
      ].join('\n'),
    );
  });

  it('leaves files without the option, and objects that are not a FrontMCP config, unchanged', () => {
    const source = [
      "import { FrontMcp } from '@frontmcp/sdk';",
      'const settings = { auth: { reopenEndedSessions: false } };',
      "@FrontMcp({ apps: [], auth: { mode: 'public' } })",
      'class Server {}',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.changedFiles).toEqual([]);
  });
});
