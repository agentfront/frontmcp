import { PassThrough } from 'node:stream';

import { ManifestSetupStep } from '../../build/exec/manifest';
import { runQuestionnaire } from '../questionnaire';

// The real @clack/prompts, reading keys from a stream instead of the terminal
const mockInput = new PassThrough();
const mockOutput = new PassThrough();
jest.mock('node:process', () => ({ ...jest.requireActual('node:process'), stdin: mockInput, stdout: mockOutput }));
jest.mock('../../../shared/prompts', () => ({ clack: async () => jest.requireActual('@clack/prompts') }));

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

  it.each([
    ['its default', { type: 'string', default: 'us-east-1' }, 'us-east-1'],
    ['nothing', { type: 'string', nullable: true }, ''],
  ])('takes %s, not the description, when Enter is pressed on an empty text step', async (_, jsonSchema, answer) => {
    const step: ManifestSetupStep = {
      id: 'region',
      prompt: 'Region',
      description: 'Cloud region to deploy to',
      jsonSchema,
      env: 'REGION',
    };

    const answered = runQuestionnaire([step]);
    await waitForScreen('Cloud region to deploy to');
    mockInput.write('\r');

    expect((await answered).answers.region).toBe(answer);
  });

  it.each([true, false])(
    'asks again when Enter is pressed on an empty required step (sensitive: %s)',
    async (sensitive) => {
      const steps: ManifestSetupStep[] = [
        {
          id: 'site',
          prompt: 'Site',
          description: 'Your site',
          jsonSchema: { type: 'string' },
          env: 'SITE',
          sensitive,
        },
      ];

      const answered = runQuestionnaire(steps);
      await waitForScreen('Your site');
      await press('\r', 'This field is required.');
      mockInput.write('abc\r');

      expect((await answered).answers.site).toBe('abc');
    },
  );
});
