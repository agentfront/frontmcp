/**
 * E2E coverage for issue #1577 — `frontmcp upgrade --dry-run` through the built CLI binary.
 *
 * A 1.13 project is given an exact `--to` version, so the run needs no registry.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { runFrontmcpCli } from './helpers/exec-cli';

const PACKAGE_JSON = JSON.stringify(
  { name: 'upgrade-sample', dependencies: { '@frontmcp/sdk': '^1.13.2' }, devDependencies: { frontmcp: '1.13.2' } },
  null,
  2,
);
const AUTH_TEST =
  "import { MockOAuthServer } from '@frontmcp/testing';\nexport const oauth = new MockOAuthServer(factory);\n";

describe('frontmcp upgrade --dry-run (issue #1577)', () => {
  let projectDir: string;

  beforeAll(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-1577-upgrade-'));
    fs.writeFileSync(path.join(projectDir, 'package.json'), PACKAGE_JSON);
    fs.writeFileSync(path.join(projectDir, 'package-lock.json'), '{}');
    fs.mkdirSync(path.join(projectDir, 'test'));
    fs.writeFileSync(path.join(projectDir, 'test', 'auth.spec.ts'), AUTH_TEST);
  });

  afterAll(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it('prints the bumps, the automatic fixes and the changes to read by hand, and writes nothing', () => {
    const { stdout, stderr, exitCode } = runFrontmcpCli(
      ['upgrade', '--dry-run', '--to', '1.14.0'],
      { NO_COLOR: '1' },
      projectDir,
    );

    expect(stderr).toBe('');
    expect(exitCode).toBe(0);
    expect(stdout).toContain('FrontMCP 1.13.2 -> 1.14.0 (npm)');
    expect(stdout).toContain('@frontmcp/sdk ^1.13.2 -> ^1.14.0');
    expect(stdout).toContain('frontmcp 1.13.2 -> 1.14.0');
    expect(stdout).toContain('BC-059 mock-oauth-server-lenient: 1 file');
    expect(stdout).toContain('BREAKING_CHANGES.v1.md#bc-058-');
    expect(stdout).toContain('Would write 2 files and run `npm install`.');
    expect(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8')).toBe(PACKAGE_JSON);
    expect(fs.readFileSync(path.join(projectDir, 'test', 'auth.spec.ts'), 'utf8')).toBe(AUTH_TEST);
  });

  it('exits 1 with a message in a folder without FrontMCP packages', () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-1577-empty-'));
    fs.writeFileSync(path.join(emptyDir, 'package.json'), '{"dependencies":{}}');
    try {
      const { stderr, exitCode } = runFrontmcpCli(
        ['upgrade', '--dry-run', '--to', '1.14.0'],
        { NO_COLOR: '1' },
        emptyDir,
      );
      expect(exitCode).toBe(1);
      expect(stderr).toContain('No @frontmcp/* or frontmcp package in package.json.');
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });
});
