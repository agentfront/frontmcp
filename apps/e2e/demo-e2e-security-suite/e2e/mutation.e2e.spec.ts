/**
 * E2E: the security suite `frontmcp create` generates (#1640) passes against the scaffolded app, and fails against a
 * server that breaks caller isolation (the mutation check): its memory and cache tests must catch the leak.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import * as path from 'path';

const appDir = 'apps/e2e/demo-e2e-security-suite';

interface JestReport {
  numFailedTests: number;
  testResults: Array<{ assertionResults: Array<{ title: string; status: string }> }>;
}

function runSuite(serverEntry: string): JestReport {
  const outDir = mkdtempSync(path.join(tmpdir(), 'security-suite-'));
  const outputFile = path.join(outDir, 'report.json');
  try {
    spawnSync(
      'npx',
      ['jest', '-c', `${appDir}/jest.e2e.config.ts`, `${appDir}/e2e/security/`, '--json', `--outputFile=${outputFile}`],
      { env: { ...process.env, SECURITY_SERVER_ENTRY: serverEntry }, encoding: 'utf8', timeout: 240_000 },
    );
    return JSON.parse(readFileSync(outputFile, 'utf8')) as JestReport;
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

function failedTitles(report: JestReport): string[] {
  return report.testResults.flatMap((file) =>
    file.assertionResults.filter((test) => test.status === 'failed').map((test) => test.title),
  );
}

describe('Generated security suite: mutation check', () => {
  it('fails when memory and cache are shared between callers', () => {
    const report = runSuite(`${appDir}/e2e/mutants/shared-state.server.ts`);

    expect(failedTitles(report)).toEqual(
      expect.arrayContaining([
        "never shows one user another user's memory",
        "never serves one user another user's cached answer",
      ]),
    );
  }, 300_000);
});
