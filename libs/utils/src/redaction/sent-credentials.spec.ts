import { redactSentCredentials, sentCredentialTexts } from './sent-credentials';

const PAIR = 'service:example-password';
const ENCODED_PAIR = Buffer.from(PAIR).toString('base64');

describe('sentCredentialTexts', () => {
  it.each([
    ['example-server-key', ['example-server-key']],
    [' Bearer example-token ', ['Bearer example-token', 'example-token']],
    [`Basic ${ENCODED_PAIR}`, [`Basic ${ENCODED_PAIR}`, ENCODED_PAIR, PAIR, 'example-password']],
    ['ApiKey example-key==', ['ApiKey example-key==', 'example-key==']],
    [
      'Token token="example-key", nonce=n-1',
      ['Token token="example-key", nonce=n-1', 'token="example-key", nonce=n-1', 'example-key', 'n-1'],
    ],
    ['Basic bm8tY29sb24=', ['Basic bm8tY29sb24=', 'bm8tY29sb24=']],
  ])('names what %s can be repeated as', (value, texts) => {
    expect(sentCredentialTexts(value)).toEqual(texts);
  });
});

describe('redactSentCredentials', () => {
  it('replaces the texts in the strings, names and numbers of an answer', async () => {
    const answer = { note: 'sent example-server-key', 'example-server-key': [1234567890], rows: 3 };
    expect(await redactSentCredentials(answer, new Set(['example-server-key', '1234567890']))).toEqual({
      note: 'sent [REDACTED]',
      '[REDACTED]': ['[REDACTED]'],
      rows: 3,
    });
  });

  it('leaves a text shorter than 8 characters, and returns an answer without any as it is', async () => {
    const answer = { plan: 'pro-max' };
    expect(await redactSentCredentials(answer, ['pro-max', 'example-server-key'])).toBe(answer);
  });

  it('lets others have their turn while it searches a large answer', async () => {
    const answer = { text: 'example-server-kex '.repeat(1_000_000), rows: Array.from({ length: 200_000 }, () => ({})) };
    let turns = 0;
    const count = () => {
      turns++;
      if (turns < 1000) setImmediate(count);
    };
    setImmediate(count);
    expect(await redactSentCredentials(answer, ['example-server-key'])).toBe(answer);
    expect(turns).toBeGreaterThan(0);
  });
});
