import { PassThrough } from 'node:stream';

import { ManifestSetupStep } from '../../build/exec/manifest';
import { runQuestionnaire } from '../questionnaire';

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
    clack: async () => ({ ...prompts, text: withStreams(prompts.text), password: withStreams(prompts.password) }),
  };
});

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

describe('questionnaire prompts, answered with keys', () => {
  beforeEach(() => {
    screen = '';
  });

  it('takes the default, not the description, when Enter is pressed on an empty text step', async () => {
    const step: ManifestSetupStep = {
      id: 'region',
      prompt: 'Region',
      description: 'Cloud region to deploy to',
      jsonSchema: { type: 'string', default: 'us-east-1' },
      env: 'REGION',
    };

    const answered = runQuestionnaire([step]);
    await waitForScreen('Region');
    mockInput.write('\r');

    expect((await answered).answers.region).toBe('us-east-1');
  });

  it('asks again when Enter is pressed on an empty required step', async () => {
    const steps: ManifestSetupStep[] = [
      { id: 'token', prompt: 'Token', jsonSchema: { type: 'string' }, env: 'TOKEN', sensitive: true },
    ];

    const answered = runQuestionnaire(steps);
    await waitForScreen('Token');
    await press('\r', 'This field is required.');
    mockInput.write('abc\r');

    expect((await answered).answers.token).toBe('abc');
  });
});
