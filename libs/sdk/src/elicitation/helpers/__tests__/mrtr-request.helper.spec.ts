/** `this.sample()` under protocol 2026-07-28: what the client is sent, and what a prompt that changes on each run does. */
import type { FrontMcpLogger } from '../../../common/interfaces/logger.interface';
import type { FrontMcpContext } from '../../../context';
import { ElicitationQuestionChangedError, SamplingNotAvailableError } from '../../../errors';
import { performSample, type SampleOptions } from '../mrtr-request.helper';

const PROMPT: SampleOptions = {
  messages: [{ role: 'user', content: { type: 'text', text: 'Summarise it' } }],
  maxTokens: 40,
};
const ANSWER = { role: 'assistant', content: { type: 'text', text: 'Short' }, model: 'spec' };

/** A request whose prompt changed `changes` times until now. */
function requestAfter(changes: number) {
  const sent: unknown[] = [];
  const resolveSampling = (prompt: unknown, onChange?: (changes: number) => void) => {
    if (changes > 0) onChange?.(changes);
    sent.push(prompt);
    return ANSWER;
  };
  return { sent, ctx: { getMrtrExchange: () => ({ resolveSampling }) } as unknown as FrontMcpContext };
}

describe('performSample', () => {
  const warn = jest.fn();
  const sender = { entryName: 'digest', logger: { warn } as unknown as FrontMcpLogger };
  beforeEach(() => warn.mockClear());

  it('sends the options that are given, and answers what the client did', () => {
    const { ctx, sent } = requestAfter(0);

    expect(performSample(ctx, { ...PROMPT, temperature: 0.2 }, sender)).toBe(ANSWER);

    expect(sent).toEqual([{ ...PROMPT, temperature: 0.2 }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns of the first prompt that changed, and ends the call at the sixth', () => {
    for (const changes of [1, 2, 5]) expect(performSample(requestAfter(changes).ctx, PROMPT, sender)).toBe(ANSWER);

    expect(warn.mock.calls).toEqual([[expect.stringMatching(/^sample: a prompt of "digest" .*no random ID\.$/)]]);
    expect(() => performSample(requestAfter(6).ctx, PROMPT, sender)).toThrow(ElicitationQuestionChangedError);
  });

  it('needs no name of who sends the prompt', () => {
    expect(performSample(requestAfter(1).ctx, PROMPT)).toBe(ANSWER);
  });

  it('is refused on a connection that cannot send it', () => {
    expect(() => performSample(undefined, PROMPT, sender)).toThrow(SamplingNotAvailableError);
  });
});
