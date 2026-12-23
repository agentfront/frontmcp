import { ToolError } from '../../../errors';
import {
  noteHandedOutCredential,
  redactHandedOutCredentials,
  redactHandedOutCredentialsInError,
} from '../credential-exposure';

const SHORT = 'placeholder-1';
const LONG = `${SHORT}-and-more`;

function requestWith(...handedOut: Array<[string, string]>): object {
  const request = {};
  for (const [provider, token] of handedOut) noteHandedOutCredential(request, provider, { type: 'bearer', token });
  return request;
}

describe('redactHandedOutCredentials', () => {
  it('scans nothing for a request that was handed no credential', () => {
    expect(redactHandedOutCredentials({}, { text: LONG })).toBeUndefined();
    expect(redactHandedOutCredentials(undefined, { text: LONG })).toBeUndefined();
  });

  it('replaces a value that holds another whole, and names the provider it came from', () => {
    const request = requestWith(['short', SHORT], ['long', LONG]);

    const redaction = redactHandedOutCredentials(request, { content: [{ type: 'text', text: `a ${LONG} b` }] });

    expect(redaction?.value).toEqual({ content: [{ type: 'text', text: 'a [REDACTED] b' }] });
    expect(redaction?.providers).toEqual(['long']);
  });

  it('replaces a multiline credential in JSON text, where its newlines and quotes are escaped', () => {
    const keyData = '-----BEGIN PRIVATE KEY-----\nMIIEvQ"placeholder"\n-----END PRIVATE KEY-----';
    const request = {};
    noteHandedOutCredential(request, 'signer', { type: 'private_key', format: 'pem', keyData });
    const text = JSON.stringify({ key: keyData });

    const redaction = redactHandedOutCredentials(request, { content: [{ type: 'text', text }] });

    expect(redaction?.value).toEqual({ content: [{ type: 'text', text: '{"key":"[REDACTED]"}' }] });
    expect(redaction?.providers).toEqual(['signer']);
  });

  it('replaces a value that is a member name, or that a link or HTML writes with escapes', () => {
    const request = requestWith(['crm', 'placeholder/1+a']);

    const redaction = redactHandedOutCredentials(request, {
      byKey: { 'placeholder/1+a': 'active' },
      link: 'https://desk.example.com/?k=placeholder%2F1%2Ba',
      html: '<b>placeholder&#x2F;1+a</b>',
    });

    expect(redaction?.value).toEqual({
      byKey: { '[REDACTED]': 'active' },
      link: 'https://desk.example.com/?k=[REDACTED]',
      html: '<b>[REDACTED]</b>',
    });
    expect(redaction?.providers).toEqual(['crm']);
  });

  it('gives a class instance that holds a value as JSON writes it', () => {
    class Connection {
      constructor(
        readonly host: string,
        readonly key: string,
      ) {}
    }
    const request = requestWith(['crm', SHORT]);

    const redaction = redactHandedOutCredentials(request, { desk: new Connection('desk', SHORT) });

    expect(redaction?.value).toEqual({ desk: { host: 'desk', key: '[REDACTED]' } });
  });

  it('copies only what changed, and leaves the given value as it was', () => {
    const request = requestWith(['crm', SHORT]);
    const untouched = { note: 'kept' };
    const answer = Object.freeze({ structuredContent: { untouched, list: ['x', SHORT] } });

    const redaction = redactHandedOutCredentials(request, answer);

    expect(redaction?.value.structuredContent).toEqual({ untouched, list: ['x', '[REDACTED]'] });
    expect(redaction?.value.structuredContent.untouched).toBe(untouched);
    expect(answer.structuredContent.list[1]).toBe(SHORT);
  });

  it('answers undefined when the value holds none, and tells only the first redaction of a request to warn', () => {
    const request = requestWith(['crm', SHORT]);

    expect(redactHandedOutCredentials(request, 'nothing here')).toBeUndefined();
    expect(redactHandedOutCredentials(request, SHORT)?.firstInRequest).toBe(true);
    expect(redactHandedOutCredentials(request, SHORT)?.firstInRequest).toBe(false);
  });
});

describe('redactHandedOutCredentialsInError', () => {
  it('redacts the message, stack and data of an error and of its cause', () => {
    const request = requestWith(['crm', SHORT]);
    const cause = new Error(`upstream said ${SHORT}`);
    const error = new ToolError(`refused ${SHORT}`, { data: { key: SHORT } });
    (error as { cause?: unknown }).cause = cause;

    const redaction = redactHandedOutCredentialsInError(request, error);

    expect(redaction?.providers).toEqual(['crm']);
    expect([error.message, cause.message]).toEqual(['refused [REDACTED]', 'upstream said [REDACTED]']);
    expect(`${error.stack}${cause.stack}`).not.toContain(SHORT);
    expect(error.publicData()).toEqual({ key: '[REDACTED]' });
  });

  it('redacts the remedy the client reads', () => {
    const request = requestWith(['crm', SHORT]);
    const error = new ToolError('refused', { remedy: { say: `retry with ${SHORT}`, args: { key: SHORT } } });

    redactHandedOutCredentialsInError(request, error);

    expect(error.remedy).toEqual({ say: 'retry with [REDACTED]', args: { key: '[REDACTED]' } });
  });
});
