import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const root = join(__dirname, '../../../..');
const fixtureDir = join(__dirname, '../fixture/ts-jest-cjs');
const jestBin = join(root, 'node_modules/jest/bin/jest.js');
// CommonJS Jest stops at jose's ES modules: a SyntaxError before Jest 30.5, wrapped in a require(esm) error from 30.5.
const JOSE_ESM_ERROR =
  /SyntaxError: (Unexpected token 'export'|Cannot use import statement outside a module)|Must use import to load ES Module/;

function runFixtureJest(config: string): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, [jestBin, '--config', config, '--ci', '--no-cache'], {
    cwd: fixtureDir,
    env: { ...process.env, CI: '1' },
    encoding: 'utf8',
    timeout: 110_000,
  });
  return { status: result.status, output: stripVTControlCharacters(`${result.stdout}${result.stderr}`) };
}

describe('@frontmcp/testing/jest-preset-unit in a ts-jest CommonJS project', () => {
  it('runs a spec that verifies a token with jose and runs a plugin hook in process', () => {
    const { status, output } = runFixtureJest('jest.config.js');

    expect(output).not.toMatch(JOSE_ESM_ERROR);
    expect(output).toMatch(/Tests:\s+2 passed, 2 total/);
    expect(status).toBe(0);
  });

  it('is what that project needs: without the preset, Jest cannot load jose', () => {
    const { status, output } = runFixtureJest('jest.without-preset.config.js');

    expect(output).toMatch(/node_modules[/\\]jose[/\\]/);
    expect(output).toMatch(JOSE_ESM_ERROR);
    expect(status).not.toBe(0);
  });
});
