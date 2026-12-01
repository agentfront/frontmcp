/**
 * `frontmcp check` boots a server in process, runs the publishing checks, and exits 1 when one fails, so CI can gate
 * a pull request on it.
 */
import * as path from 'node:path';

import { ensureDir, mkdtemp, rm, writeFile } from '@frontmcp/utils';

import { getFixtureDir, runFrontmcpCli } from './helpers/exec-cli';

const SCRATCH_ROOT = path.resolve(__dirname, '..');

/** CI forces color on, which splits each finding's line with escape codes; the assertions read plain text. */
function check(cwd: string, ...extra: string[]) {
  return runFrontmcpCli(['check', ...extra], { NO_COLOR: '1' }, cwd, 90_000);
}

describe('frontmcp check', () => {
  it('passes the fixture on errors and fails it on warnings', () => {
    const passed = check(getFixtureDir());
    expect(passed.exitCode).toBe(0);
    expect(passed.stdout).toContain('warning tool-annotations: tool add has no readOnlyHint annotation');
    expect(passed.stdout).toMatch(/\[check\] passed: 0 error\(s\), \d+ warning\(s\), failing on error/);

    expect(check(getFixtureDir(), '--fail-on', 'warning').exitCode).toBe(1);
  });

  describe('on a server with a tool that has no description', () => {
    let projectDir: string;

    beforeAll(async () => {
      projectDir = await mkdtemp(path.join(SCRATCH_ROOT, '.scratch-check-'));
      await ensureDir(path.join(projectDir, 'src'));
      await writeFile(
        path.join(projectDir, 'src', 'main.ts'),
        `import 'reflect-metadata';
import { z } from 'zod';
import { App, FrontMcp, LogLevel, Tool, ToolContext } from '@frontmcp/sdk';

@Tool({ name: 'lookup', inputSchema: { city: z.string().describe('City name') }, annotations: { readOnlyHint: true } })
class LookupTool extends ToolContext {
  async execute(input: { city: string }) {
    return { city: input.city };
  }
}

@App({ name: 'weather', tools: [LookupTool] })
class WeatherApp {}

@FrontMcp({ info: { name: 'Check Demo', version: '1.0.0' }, apps: [WeatherApp], logging: { level: LogLevel.Off } })
export default class Server {}
`,
      );
    });

    afterAll(async () => {
      await rm(projectDir, { recursive: true, force: true });
    });

    it('fails with the finding and its fix', () => {
      const failed = check(projectDir);
      expect(failed.exitCode).toBe(1);
      expect(failed.stdout).toContain('error   description: tool lookup has no description');
      expect(failed.stdout).toContain('fix: Set a description');
      expect(failed.stdout).toContain('[check] failed: 1 error(s), 0 warning(s), failing on error');
    });

    it('prints a JSON report for CI with --json', () => {
      const failed = check(projectDir, '--json');
      expect(failed.exitCode).toBe(1);
      expect(JSON.parse(failed.stdout)).toEqual({
        ok: false,
        failOn: 'error',
        errors: 1,
        warnings: 0,
        findings: [
          {
            check: 'description',
            severity: 'error',
            fix: expect.any(String),
            target: 'tool lookup',
            message: 'has no description',
          },
        ],
      });
    });

    it('passes once frontmcp.config disables the check', async () => {
      await writeFile(
        path.join(projectDir, 'frontmcp.config.json'),
        JSON.stringify({ name: 'check-demo', deployments: [{ target: 'node' }], check: { disable: ['description'] } }),
      );
      const passed = check(projectDir);
      expect(passed.exitCode).toBe(0);
      expect(passed.stdout).toContain('[check] passed: 0 error(s), 0 warning(s), failing on error');
    });
  });
});
