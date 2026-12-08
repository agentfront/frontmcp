import { mcpMatchers } from '../mcp-matchers';

import type {} from '../matcher-types';

expect.extend(mcpMatchers);

const uploadRequest = {
  raw: { resultType: 'upload_required', content: [], uploads: [{ fileId: 'b' }, { fileId: 'a' }], requestState: 's' },
};

describe('toRequireUpload', () => {
  it('passes an upload_required result, and checks the file ids when given', () => {
    expect(uploadRequest).toRequireUpload();
    expect(uploadRequest).toRequireUpload(['a', 'b']);
    expect(() => expect(uploadRequest).toRequireUpload(['a'])).toThrow('Expected upload targets for a, got a, b');
  });

  it('fails a complete result', () => {
    expect({ raw: { content: [] } }).not.toRequireUpload();
    expect(() => expect({ raw: { resultType: 'complete' } }).toRequireUpload()).toThrow('got resultType complete');
  });
});
