import { mockOAuthServerLenient } from '../mock-oauth-server-lenient';
import { runOnFiles } from './memory-project';

const FILE = '/project/e2e/auth.e2e.spec.ts';

function transform(source: string) {
  const { files, report } = runOnFiles(mockOAuthServerLenient, { [FILE]: source });
  return { output: files[FILE], report };
}

describe('mock-oauth-server-lenient automatic fix (BC-059)', () => {
  it('keeps the 1.13 defaults on a multi-line options object', () => {
    const before = [
      "import { MockOAuthServer, TestTokenFactory } from '@frontmcp/testing';",
      '',
      'const oauth = new MockOAuthServer(factory, {',
      '  autoApprove: true,',
      '  testUser,',
      '});',
      '',
    ].join('\n');
    const after = [
      "import { MockOAuthServer, TestTokenFactory } from '@frontmcp/testing';",
      '',
      'const oauth = new MockOAuthServer(factory, {',
      '  autoApprove: true,',
      '  testUser,',
      "  pkce: 'lenient',",
      '  resourceIndicators: false,',
      '});',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('adds an options object when there is none, and only the missing option otherwise', () => {
    const before = [
      "import { MockOAuthServer as Mock } from '@frontmcp/auth/testing';",
      'const plain = new Mock(factory);',
      "const strict = new Mock(factory, { pkce: 'strict' });",
      '',
    ].join('\n');
    const after = [
      "import { MockOAuthServer as Mock } from '@frontmcp/auth/testing';",
      "const plain = new Mock(factory, { pkce: 'lenient', resourceIndicators: false });",
      "const strict = new Mock(factory, { pkce: 'strict', resourceIndicators: false });",
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('leaves a server that already chose both options alone', () => {
    const source = [
      "const { MockOAuthServer } = require('@frontmcp/testing');",
      "import { MockOAuthServer as Mock } from '@frontmcp/testing';",
      "new Mock(factory, { pkce: 'strict', resourceIndicators: true });",
      '',
    ].join('\n');

    expect(transform(source).output).toBe(source);
  });

  it('reports options it cannot see instead of editing them', () => {
    const source = [
      "import { MockOAuthServer } from '@frontmcp/testing';",
      'const fromVariable = new MockOAuthServer(factory, options);',
      'const spread = new MockOAuthServer(factory, { ...options });',
      'const spreadArguments = new MockOAuthServer(...args);',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.notes.map((note) => note.line)).toEqual([2, 3, 4]);
  });

  it('changes nothing in unrelated code', () => {
    const source = [
      "import { MockOAuthServer } from './local-mock';",
      'const local = new MockOAuthServer(factory);',
      "import { MockOAuthServer as Shared } from '@frontmcp/testing';",
      'function make(Shared: new (factory: unknown) => unknown) {',
      '  return new Shared(factory);',
      '}',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.notes).toEqual([]);
  });
});
