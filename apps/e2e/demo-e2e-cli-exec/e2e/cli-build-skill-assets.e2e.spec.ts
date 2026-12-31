/**
 * `frontmcp build --target cli` stages the resource folders of a `@Skill` beside the CLI, without their hidden files.
 */
import * as path from 'node:path';

import { readdir, readFile, writeFile } from '@frontmcp/utils';

import { createScratchProject, removeScratchProject } from './helpers/dev-cli';
import { runFrontmcpCli } from './helpers/exec-cli';

const BUILD_TIMEOUT_MS = 150_000;

describe('the resource folders of a skill in a cli build', () => {
  let projectDir: string;

  beforeAll(async () => {
    projectDir = await createScratchProject('build-skill-assets', {
      '.claude/assets/lenses.md': 'Every lens.\n',
      '.claude/assets/guides/naming.md': 'Name lenses by focal length.\n',
      '.claude/assets/.draft.md': 'Not ready.\n',
      '.claude/assets/.notes/later.md': 'Not ready either.\n',
      'frontmcp.config.js': `module.exports = {
  name: 'skill-assets-demo',
  version: '1.0.0',
  entry: './src/main.ts',
  deployments: [{ target: 'cli' }],
};\n`,
      'src/main.ts': '',
    });
    await writeFile(
      path.join(projectDir, 'src', 'main.ts'),
      `import 'reflect-metadata';
import { App, FrontMcp, LogLevel, Skill } from '@frontmcp/sdk';

@Skill({
  name: 'lens-review',
  description: 'Review a lens catalog',
  instructions: '# Lens review',
  resources: { assets: ${JSON.stringify(`${projectDir}/src/../.claude/assets`)} },
})
class LensReviewSkill {}

@App({ name: 'lens', skills: [LensReviewSkill] })
class LensApp {}

@FrontMcp({
  info: { name: 'Skill Assets', version: '1.0.0' },
  apps: [LensApp],
  auth: { mode: 'public' },
  logging: { level: LogLevel.Warn, enableConsole: false },
})
export default class Server {}
`,
    );
  });

  afterAll(async () => {
    await removeScratchProject(projectDir);
  });

  it('have their visible files only, also below a hidden folder that the path reaches through /src/../', async () => {
    const { exitCode, stdout, stderr } = runFrontmcpCli(
      ['build', '--target', 'cli', '--js'],
      undefined,
      projectDir,
      BUILD_TIMEOUT_MS,
    );
    expect({ exitCode, output: exitCode === 0 ? '' : stdout + stderr }).toEqual({ exitCode: 0, output: '' });

    const outDir = path.join(projectDir, 'dist', 'cli');
    const manifest = JSON.parse(await readFile(path.join(outDir, '_skills', 'manifest.json')));
    const staged = path.join(outDir, manifest['lens-review'].assets);
    expect((await readdir(staged)).sort()).toEqual(['guides', 'lenses.md']);
    expect(await readFile(path.join(staged, 'lenses.md'))).toBe('Every lens.\n');
    expect(await readFile(path.join(staged, 'guides', 'naming.md'))).toBe('Name lenses by focal length.\n');
  }, 180_000);
});
