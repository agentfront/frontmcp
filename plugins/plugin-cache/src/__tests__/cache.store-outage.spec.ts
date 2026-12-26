import { reasonOf } from '../cache.store-outage';

describe('reasonOf', () => {
  it('gives the reason of an answer the client cannot read, under the same name', () => {
    const unreadable = new Error('Unable to parse response body: <html>502 Bad Gateway</html>');
    unreadable.name = 'UpstashJSONParseError';

    expect(String(reasonOf(unreadable))).toBe('UpstashJSONParseError: Unable to parse response body');
  });

  it('gives any other failure as it is', () => {
    const closed = new Error('Connection is closed.');

    expect(reasonOf(closed)).toBe(closed);
    expect(reasonOf('no answer')).toBe('no answer');
  });
});
