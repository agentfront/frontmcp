import { mkdir, mkdtemp, realpath, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

import type { ExtractedSchema } from '../../exec/cli-runtime/schema-extractor';
import { reportPackageFiles } from '../index';

describe('reportPackageFiles', () => {
  let project: string;
  let output: jest.SpyInstance;

  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'package-files-')));
    await mkdir(join(project, 'node_modules/@acme/desk/skills/handbook'), { recursive: true });
    await writeFile(join(project, 'node_modules/@acme/desk/skills/handbook/SKILL.md'), 'Handbook');
  });

  beforeEach(() => (output = jest.spyOn(console, 'log').mockImplementation(() => undefined)));

  afterEach(() => output.mockRestore());

  afterAll(() => rm(project, { recursive: true, force: true }));

  const schemaWith = (named: Partial<ExtractedSchema>) => ({ skillAssets: [], ...named }) as unknown as ExtractedSchema;

  it('warns of each file that an installed package names, with the package and what names it', async () => {
    const desk = join(project, 'node_modules/@acme/desk');
    await reportPackageFiles(
      project,
      schemaWith({
        fileWidgets: [{ namedBy: 'tool "desk.report"', source: { file: join(desk, 'dist/report.widget.tsx') } }],
        skillAssets: [
          { skillName: 'handbook', baseDir: join(desk, 'skills/handbook'), instructionContent: 'Handbook' },
          { skillName: 'review', resourceDirs: { references: join(desk, 'skills/review/references') } },
        ],
      }),
    );

    const warnings = output.mock.calls.flat().join('\n');
    for (const line of [
      'not bundled for tool "desk.report": @acme/desk/dist/report.widget.tsx is a file of the package "@acme/desk"',
      'not bundled for skill "handbook": @acme/desk/skills/handbook/SKILL.md is a file of the package "@acme/desk"',
      'not bundled for skill "review": @acme/desk/skills/review/references is a file of the package "@acme/desk"',
    ]) {
      expect(warnings).toContain(line);
    }
  });

  it('says nothing of a server whose packages name no file', async () => {
    const skillAssets = [{ skillName: 'inline', baseDir: join(project, 'src'), instructionContent: 'Text' }];
    await reportPackageFiles(project, schemaWith({ fileWidgets: [], skillAssets }));

    expect(output).not.toHaveBeenCalled();
  });
});
