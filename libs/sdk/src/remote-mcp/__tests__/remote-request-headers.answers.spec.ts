/** The answer of a remote has `[REDACTED]` where it repeats a credential the requests of its call carried. */
import { createRemoteRequestFetch, createRemoteRequestScopes, withRemoteAnswer } from '../remote-request-headers';

const KEY = 'example-server-key';
const ENCODED_PAIR = Buffer.from('service:example-password').toString('base64');

describe('withRemoteAnswer', () => {
  afterEach(() => jest.restoreAllMocks());

  /** What the call passes on when the remote answers `text`. */
  async function answerWith(text: string, callerHeaders: Record<string, string>, connectionCredentials: string[] = []) {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(text));
    const scopes = createRemoteRequestScopes();
    const send = createRemoteRequestFetch(scopes, true, undefined, connectionCredentials);
    return withRemoteAnswer(scopes, callerHeaders, async () => {
      const response = await send('https://remote.example/mcp');
      return { content: [{ type: 'text', text: await response.text() }] };
    });
  }
  const textOf = (text: string) => ({ content: [{ type: 'text', text }] });

  it('replaces a credential of the call and one of the connection', async () => {
    expect(await answerWith(`got ${KEY}`, { 'X-Api-Key': KEY })).toEqual(textOf('got [REDACTED]'));
    expect(await answerWith(`got ${KEY}`, {}, [`Bearer ${KEY}`])).toEqual(textOf('got [REDACTED]'));
  });

  it('replaces the password a Basic credential holds', async () => {
    const headers = { Authorization: `Basic ${ENCODED_PAIR}` };
    expect(await answerWith(`service, example-password`, headers)).toEqual(textOf('service, [REDACTED]'));
  });

  it('replaces the key alone, whatever the scheme it is sent with', async () => {
    for (const Authorization of [`Token ${KEY}`, `ApiKey ${KEY}`, `Token token="${KEY}"`]) {
      expect(await answerWith(`got ${KEY}`, { Authorization })).toEqual(textOf('got [REDACTED]'));
    }
  });

  it('keeps the word of a known scheme, whatever its letter case and the space after it', async () => {
    for (const Authorization of [`Bearer ${KEY}`, `bearer\t${KEY}`, `BASIC ${KEY}`, `DPoP \t${KEY}`]) {
      const scheme = Authorization.slice(0, -KEY.length);
      expect(await answerWith(`got ${Authorization}`, { Authorization })).toEqual(textOf(`got ${scheme}[REDACTED]`));
    }
  });

  it('leaves a credential shorter than 8 characters', async () => {
    expect(await answerWith('the plan is pro-max', { 'X-Api-Key': 'pro-max' })).toEqual(textOf('the plan is pro-max'));
  });
});
