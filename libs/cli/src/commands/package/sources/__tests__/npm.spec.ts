import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { runCmd } from '@frontmcp/utils';

import { packageManagerCommand } from '../../../../shared/tool-command';
import { fetchFromNpm } from '../npm';

jest.mock('@frontmcp/utils', () => ({ ...jest.requireActual('@frontmcp/utils'), runCmd: jest.fn() }));

describe('fetchFromNpm', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'frontmcp-npm-source-'));
    (runCmd as jest.Mock).mockReset();
    (runCmd as jest.Mock).mockImplementation(async (command: string) => {
      if (command === 'tar') fs.mkdirSync(path.join(tmpDir, 'package'));
      else fs.writeFileSync(path.join(tmpDir, 'demo-app-1.0.0.tgz'), '');
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('packs the package with npm without running any of its scripts', async () => {
    const extracted = await fetchFromNpm('demo-app@1.0.0', tmpDir, 'https://registry.example.com');

    const packArgs = [
      'pack',
      'demo-app@1.0.0',
      '--ignore-scripts',
      '--pack-destination',
      tmpDir,
      '--registry',
      'https://registry.example.com',
    ];
    // On Windows npm can run as node with npm-cli.js first, so the expected command line comes from the same helper.
    const expected = packageManagerCommand('npm', packArgs);
    const [command, args] = (runCmd as jest.Mock).mock.calls[0] as [string, string[]];
    expect(command).toBe(expected.command);
    expect(args).toEqual(expected.args);
    expect(extracted).toBe(path.join(tmpDir, 'package'));
  });
});
