import { resetRuntimeContext } from '@frontmcp/utils';

import { storeKeepsPlainRecords, storeNeedsSecret } from '../store-secret.messages';

const MESSAGES = [
  ['the refusal in production', storeNeedsSecret],
  ['the warning in development', storeKeepsPlainRecords],
] as const;

describe('why a SQLite store needs a secret', () => {
  const platform = process.platform;
  const onPlatform = (value: string) => {
    Object.defineProperty(process, 'platform', { value });
    resetRuntimeContext();
  };

  afterEach(() => onPlatform(platform));

  it.each(MESSAGES)('%s says on Windows that the server cannot tell', (_case, message) => {
    onPlatform('win32');

    expect(message('sqlite', 'answers')).toContain(
      'as on Windows the server cannot tell whether other users can read or replace its file',
    );
  });

  it.each(MESSAGES)('%s names what other users can do elsewhere', (_case, message) => {
    onPlatform('linux');

    expect(message('sqlite', 'answers')).toContain(
      'as other users can read or replace its file, or write in its folder',
    );
  });

  it('gives no reason for a store that is no file', () => {
    expect(storeNeedsSecret('redis', 'answers')).toContain('encrypts the answers in it: set the secret');
  });
});
