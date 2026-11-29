/**
 * `frontmcp inspector` runs npx from an empty folder of its own, so the project's installed copies are not taken,
 * in the project's folder, and removes that folder afterwards.
 */
import * as fs from 'node:fs';

import { runInspector } from '../inspector';

const launches: Array<{ args: string[]; cwd?: string; prefixWasEmpty: boolean }> = [];

jest.mock('../../../config', () => ({
  resolveConfig: jest.fn().mockResolvedValue({ config: undefined, effectiveEnv: {} }),
}));
jest.mock('../../../shared/tool-command', () => ({
  packageManagerCommand: (command: string, args: string[]) => ({ label: command, command, args }),
  runTool: jest.fn(async ({ args }: { args: string[] }, options: { cwd?: string }) => {
    const prefix = args[args.indexOf('--prefix') + 1];
    launches.push({ args, cwd: options.cwd, prefixWasEmpty: fs.readdirSync(prefix).length === 0 });
  }),
}));

beforeAll(() => jest.spyOn(console, 'log').mockImplementation(() => undefined));
afterAll(() => jest.restoreAllMocks());

describe('runInspector', () => {
  it('runs npx with an empty folder of its own as its prefix, in the project folder, and removes it', async () => {
    await runInspector();

    const [launch] = launches;
    const prefix = launch.args[launch.args.indexOf('--prefix') + 1];
    expect(launch.args.slice(0, 2)).toEqual(['--prefix', prefix]);
    expect(launch.prefixWasEmpty).toBe(true);
    expect(launch.cwd).toBe(process.cwd());
    expect(fs.existsSync(prefix)).toBe(false);
  });
});
