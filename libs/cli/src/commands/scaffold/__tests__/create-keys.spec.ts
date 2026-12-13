import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';

import { mkdtemp, readFile, rm } from '@frontmcp/utils';

import { runCreate } from '../create';

// The real @clack/prompts, reading keys from a stream instead of the terminal
const mockInput = new PassThrough();
const mockOutput = new PassThrough();
jest.mock('../../../shared/prompts', () => {
  const prompts = jest.requireActual('@clack/prompts');
  const withStreams =
    (prompt: (opts: object) => Promise<unknown>) =>
    (opts: object): Promise<unknown> =>
      prompt({ ...opts, input: mockInput, output: mockOutput });
  return {
    clack: async () => ({
      ...prompts,
      intro: () => undefined,
      outro: () => undefined,
      text: withStreams(prompts.text),
      select: withStreams(prompts.select),
      confirm: withStreams(prompts.confirm),
    }),
  };
});

jest.mock('child_process', () => ({ ...jest.requireActual('child_process'), execSync: jest.fn() }));

let screen = '';
mockOutput.on('data', (chunk: Buffer) => (screen += chunk.toString()));

async function waitForScreen(text: string): Promise<void> {
  const until = Date.now() + 5000;
  while (!screen.includes(text)) {
    if (Date.now() > until) throw new Error(`"${text}" never shown; the screen was:\n${screen}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function press(keys: string, nextScreen: string): Promise<void> {
  screen = '';
  mockInput.write(keys);
  await waitForScreen(nextScreen);
}

describe('frontmcp create, answered with keys', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'cli-create-keys-'));
    jest.spyOn(process, 'cwd').mockReturnValue(tempDir);
    jest.spyOn(process, 'chdir').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    Object.defineProperty(process.stdin, 'isTTY', { value: true, writable: true, configurable: true });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    Object.defineProperty(process.stdin, 'isTTY', { value: false, writable: true, configurable: true });
    await rm(tempDir, { recursive: true, force: true });
  });

  it('asks for the project name again after an empty Enter, then takes the defaults', async () => {
    const created = runCreate(undefined, {});

    await waitForScreen('Project name');
    await press('\r', 'Project name is required');
    await press('demo\r', 'Project type');
    await press('\r', 'Select deployment target');
    await press('\r', 'Redis setup');
    await press('\r', 'Package manager');
    await press('\r', 'Set up GitHub Actions CI/CD?');
    mockInput.write('\r');
    await created;

    const pkg = JSON.parse(await readFile(path.join(tempDir, 'demo', 'package.json')));
    expect(pkg.name).toBe('demo');
    expect(screen).toContain('Yes');
  });
});
