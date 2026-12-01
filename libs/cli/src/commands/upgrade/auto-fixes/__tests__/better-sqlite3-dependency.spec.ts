import { betterSqlite3Dependency } from '../better-sqlite3-dependency';
import { runOnFiles } from './memory-project';

const MANIFEST = '/project/package.json';

function manifest(dependencies: Record<string, string>): string {
  return JSON.stringify({ name: 'app', dependencies }, null, 2) + '\n';
}

describe('better-sqlite3-dependency automatic fix (BC-060)', () => {
  it('adds better-sqlite3 to a package whose code imports it', () => {
    const { files, report } = runOnFiles(betterSqlite3Dependency, {
      [MANIFEST]: manifest({ '@frontmcp/storage-sqlite': '^1.13.2' }),
      '/project/src/report.ts':
        "import Database from 'better-sqlite3';\nexport const open = () => new Database(':memory:');\n",
    });

    expect(files[MANIFEST]).toBe(manifest({ '@frontmcp/storage-sqlite': '^1.13.2', 'better-sqlite3': '^12.6.2' }));
    expect(report.changedFiles).toEqual([MANIFEST]);
  });

  it('finds require() in JavaScript, and edits only the workspace that imports it', () => {
    const workspace = '/project/packages/api/package.json';
    const { files } = runOnFiles(betterSqlite3Dependency, {
      [MANIFEST]: manifest({ '@frontmcp/storage-sqlite': '^1.13.2' }),
      [workspace]: manifest({ '@frontmcp/storage-sqlite': '^1.13.2' }),
      '/project/packages/api/src/db.cjs': "const Database = require('better-sqlite3');\n",
    });

    expect(JSON.parse(files[workspace]).dependencies['better-sqlite3']).toBe('^12.6.2');
    expect(files[MANIFEST]).toBe(manifest({ '@frontmcp/storage-sqlite': '^1.13.2' }));
  });

  it('changes nothing for type-only imports, a declared driver, or a project without the storage package', () => {
    const cases: Record<string, string>[] = [
      {
        [MANIFEST]: manifest({ '@frontmcp/storage-sqlite': '^1.13.2' }),
        '/project/src/types.ts': "import type { Database } from 'better-sqlite3';\n",
      },
      {
        [MANIFEST]: manifest({ '@frontmcp/storage-sqlite': '^1.13.2', 'better-sqlite3': '^11.0.0' }),
        '/project/src/db.ts': "import Database from 'better-sqlite3';\n",
      },
      {
        [MANIFEST]: manifest({ '@frontmcp/sdk': '^1.13.2' }),
        '/project/src/db.ts': "import Database from 'better-sqlite3';\n",
      },
    ];

    for (const files of cases) {
      const run = runOnFiles(betterSqlite3Dependency, files);
      expect(run.files).toEqual(files);
      expect(run.report.changedFiles).toEqual([]);
    }
  });
});
