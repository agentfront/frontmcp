import { availabilityPlatformOs } from '../availability-platform-os';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/tools.ts';

function transform(source: string) {
  const { files, report } = runOnFiles(availabilityPlatformOs, { [FILE]: source });
  return { output: files[FILE], report };
}

describe('availability-platform-os automatic fix (BC2-182)', () => {
  it('renames availableWhen.platform to os, quoted or shorthand', () => {
    const before = [
      "import { Tool } from '@frontmcp/sdk';",
      "@Tool({ name: 'a', inputSchema: {}, availableWhen: { platform: ['darwin'], runtime: ['node'] } })",
      'class A {}',
      "export const b = { availableWhen: { 'platform': ['linux'] } };",
      "const platform = ['win32'];",
      'export const c = { availableWhen: { platform } };',
      '',
    ].join('\n');
    const after = [
      "import { Tool } from '@frontmcp/sdk';",
      "@Tool({ name: 'a', inputSchema: {}, availableWhen: { os: ['darwin'], runtime: ['node'] } })",
      'class A {}',
      "export const b = { availableWhen: { 'os': ['linux'] } };",
      "const platform = ['win32'];",
      'export const c = { availableWhen: { os: platform } };',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('reads os off the runtime context', () => {
    const before = [
      "import { getRuntimeContext } from '@frontmcp/utils';",
      'const onMac = getRuntimeContext().platform === "darwin";',
      'class T { run() { return this.runtimeContext.platform; } }',
      'const other = process.platform;',
      '',
    ].join('\n');

    expect(transform(before).output).toBe(
      before.replace('().platform', '().os').replace('runtimeContext.platform', 'runtimeContext.os'),
    );
  });

  it('notes a platform beside an os and leaves it', () => {
    const before = "export const a = { availableWhen: { os: ['linux'], platform: ['darwin'] } };\n";

    const { output, report } = transform(before);

    expect(output).toBe(before);
    expect(report.notes).toEqual([
      { file: FILE, line: 1, message: 'merge availableWhen.platform into availableWhen.os' },
    ]);
  });
});
