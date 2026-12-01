import { directMcpServerScope } from '../direct-mcp-server-scope';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/double.spec.ts';

function transform(source: string) {
  const { files, report } = runOnFiles(directMcpServerScope, { [FILE]: source });
  return { output: files[FILE], report };
}

describe('direct-mcp-server-scope automatic fix (BC-061)', () => {
  it('adds a scope stub to a multi-line test double typed DirectMcpServer', () => {
    const before = [
      "import type { DirectMcpServer } from '@frontmcp/sdk';",
      '',
      'const double: DirectMcpServer = {',
      '  ready,',
      '  listTools,',
      '  dispose,',
      '};',
      '',
    ].join('\n');
    const after = [
      "import type { DirectMcpServer } from '@frontmcp/sdk';",
      '',
      'const double: DirectMcpServer = {',
      '  ready,',
      '  listTools,',
      '  dispose,',
      "  scope: {} as unknown as DirectMcpServer['scope'],",
      '};',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('uses the local name of an aliased import, and handles satisfies and one-line literals', () => {
    const before = [
      "import { type DirectMcpServer as Server } from '@frontmcp/react';",
      'const first: Server = { ready, dispose };',
      'const second = { ready } satisfies Server;',
      '',
    ].join('\n');
    const after = [
      "import { type DirectMcpServer as Server } from '@frontmcp/react';",
      "const first: Server = { ready, dispose, scope: {} as unknown as Server['scope'] };",
      "const second = { ready, scope: {} as unknown as Server['scope'] } satisfies Server;",
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('leaves an object that already has a scope alone', () => {
    const source = [
      "import type { DirectMcpServer } from '@frontmcp/sdk';",
      'const double: DirectMcpServer = { ready, scope: base.scope };',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.changedFiles).toEqual([]);
  });

  it('reports a spread and a class instead of editing them', () => {
    const source = [
      "import type { DirectMcpServer } from '@frontmcp/sdk';",
      'const double: DirectMcpServer = { ...base, ready };',
      'class Wrapper implements DirectMcpServer {',
      '  ready = base.ready;',
      '}',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.notes.map((note) => note.line)).toEqual([2, 3]);
  });

  it('changes nothing in unrelated code: another DirectMcpServer, or a shadowing declaration', () => {
    const source = [
      "import type { DirectMcpServer } from './my-types';",
      'const double: DirectMcpServer = { ready };',
      "import type { DirectMcpServer as SdkServer } from '@frontmcp/sdk';",
      'function wrap<SdkServer>(server: SdkServer) {',
      '  const inner: SdkServer = { ready };',
      '  return inner;',
      '}',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.notes).toEqual([]);
  });

  it('skips JavaScript files, which carry no type annotations', () => {
    const { files, report } = runOnFiles(directMcpServerScope, {
      '/project/src/double.js': "/** @type {import('@frontmcp/sdk').DirectMcpServer} */\nconst double = { ready };\n",
    });

    expect(report.changedFiles).toEqual([]);
    expect(files['/project/src/double.js']).toContain('const double = { ready };');
  });
});
