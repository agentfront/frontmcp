import { esmAppNamespace } from '../esm-app-namespace';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/server.ts';

function transform(source: string) {
  const { files, report } = runOnFiles(esmAppNamespace, { [FILE]: source });
  return { output: files[FILE], report };
}

describe('esm-app-namespace automatic fix (BC2-044)', () => {
  it('pins the full package name as the namespace of an App.esm() call without options', () => {
    const before = [
      "import { App, FrontMcp } from '@frontmcp/sdk';",
      "@FrontMcp({ info, apps: [App.esm('@acme/status-tools@^1.0.0'), App.esm(`plain-tools`)] })",
      'class Server {}',
      '',
    ].join('\n');
    const after = [
      "import { App, FrontMcp } from '@frontmcp/sdk';",
      "@FrontMcp({ info, apps: [App.esm('@acme/status-tools@^1.0.0', { namespace: '@acme/status-tools' }), App.esm(`plain-tools`, { namespace: 'plain-tools' })] })",
      'class Server {}',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.changedFiles).toEqual([FILE]);
    expect(report.notes).toEqual([]);
  });

  it('adds the namespace to an options literal, one line or several', () => {
    const before = [
      "import { App as SdkApp } from '@frontmcp/sdk';",
      "const one = SdkApp.esm('@acme/tools@1.2.0', { cacheTTL: 0 });",
      "const two = SdkApp.esm('@acme/other', {",
      '  cacheTTL: 0,',
      '});',
      "const three = SdkApp.esm('@acme/empty', {});",
      '',
    ].join('\n');
    const after = [
      "import { App as SdkApp } from '@frontmcp/sdk';",
      "const one = SdkApp.esm('@acme/tools@1.2.0', { cacheTTL: 0, namespace: '@acme/tools' });",
      "const two = SdkApp.esm('@acme/other', {",
      '  cacheTTL: 0,',
      "  namespace: '@acme/other',",
      '});',
      "const three = SdkApp.esm('@acme/empty', { namespace: '@acme/empty' });",
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('leaves calls that set a namespace or a name alone', () => {
    const source = [
      "import { App } from '@frontmcp/sdk';",
      "const a = App.esm('@acme/tools', { namespace: 'tools' });",
      "const b = App.esm('@acme/tools', { name: 'tools' });",
      "const c = App.remote('https://api.example.com/mcp');",
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.changedFiles).toEqual([]);
  });

  it('reaches calls with a space or a line break before the parenthesis', () => {
    const before = [
      "import { App } from '@frontmcp/sdk';",
      "const a = App.esm ('@acme/status-tools');",
      "const b = App.esm\n  ('@acme/other');",
      '',
    ].join('\n');
    const after = [
      "import { App } from '@frontmcp/sdk';",
      "const a = App.esm ('@acme/status-tools', { namespace: '@acme/status-tools' });",
      "const b = App.esm\n  ('@acme/other', { namespace: '@acme/other' });",
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('pins a namespace or name set to undefined like an omitted one', () => {
    const before = [
      "import { App } from '@frontmcp/sdk';",
      "const a = App.esm('@acme/tools', { namespace: undefined });",
      "const b = App.esm('@acme/other', { name: void 0, cacheTTL: 0 });",
      "const c = App.esm('@acme/named', { namespace: undefined, name: 'named' });",
      '',
    ].join('\n');
    const after = [
      "import { App } from '@frontmcp/sdk';",
      "const a = App.esm('@acme/tools', { namespace: '@acme/tools' });",
      "const b = App.esm('@acme/other', { name: void 0, cacheTTL: 0, namespace: '@acme/other' });",
      "const c = App.esm('@acme/named', { namespace: undefined, name: 'named' });",
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.notes).toEqual([]);
  });

  it('notes a namespace or name that a conditional may leave undefined', () => {
    const source = [
      "import { App } from '@frontmcp/sdk';",
      "const a = App.esm('@acme/tools', { namespace: prod ? 'tools' : undefined });",
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.notes).toEqual([expect.objectContaining({ line: 2, message: expect.stringContaining('undefined') })]);
  });

  it('notes a void that runs code, and keeps it', () => {
    const source = [
      "import { App } from '@frontmcp/sdk';",
      "const a = App.esm('@acme/tools', { namespace: void configure() });",
      "const b = App.esm('@acme/other', { name: void track('other') });",
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.notes.map((note) => note.line)).toEqual([2, 3]);
  });

  it('treats a local binding named undefined as a namespace the call sets', () => {
    const source = [
      "import { App } from '@frontmcp/sdk';",
      'function mount(undefined: string) {',
      "  return App.esm('@acme/tools', { namespace: undefined });",
      '}',
      'const undefinedShadow = (undefined: string) => App.esm(`@acme/other`, { name: undefined });',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.notes).toEqual([]);
  });

  it('notes calls whose specifier or options it cannot read', () => {
    const source = [
      "import { App } from '@frontmcp/sdk';",
      'const a = App.esm(specifier);',
      "const b = App.esm('@acme/tools', options);",
      "const c = App.esm('@acme/tools', { ...options });",
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.notes.map((note) => note.line)).toEqual([2, 3, 4]);
  });

  it('notes a standalone app, whose path follows the new id', () => {
    const source = [
      "import { App } from '@frontmcp/sdk';",
      "const a = App.esm('@acme/tools', { standalone: true });",
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toContain("{ standalone: true, namespace: '@acme/tools' }");
    expect(report.notes).toEqual([
      expect.objectContaining({ line: 2, message: expect.stringContaining('/@acme/tools') }),
    ]);
  });

  it('ignores an App that is not the SDK one', () => {
    const source = ["import { App } from './my-app';", "const a = App.esm('@acme/tools');", ''].join('\n');

    expect(transform(source).output).toBe(source);
  });
});
