import { codecallMaxSteps } from '../codecall-max-steps';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/main.ts';

function transform(source: string) {
  const { files, report } = runOnFiles(codecallMaxSteps, { [FILE]: source });
  return { output: files[FILE], report };
}

describe('codecall-max-steps automatic fix (BC2-184)', () => {
  it('renames vm.maxSteps to vm.maxToolCalls in CodeCallPlugin.init()', () => {
    const before = [
      "import { CodeCallPlugin } from '@frontmcp/plugin-codecall';",
      '',
      'export const plugin = CodeCallPlugin.init({',
      "  mode: 'codecall_only',",
      "  vm: { preset: 'secure', maxSteps: 50 },",
      '});',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(before.replace('maxSteps: 50', 'maxToolCalls: 50'));
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('deletes a maxSteps beside maxToolCalls, and follows the default import', () => {
    const before = [
      "import CodeCall from '@frontmcp/plugin-codecall';",
      'CodeCall.init({ vm: { maxToolCalls: 20, maxSteps: 20 } });',
      '',
    ].join('\n');

    expect(transform(before).output).toBe(
      "import CodeCall from '@frontmcp/plugin-codecall';\nCodeCall.init({ vm: { maxToolCalls: 20 } });\n",
    );
  });

  it("leaves another plugin's maxSteps alone", () => {
    const before = [
      "import { CodeCallPlugin } from '@frontmcp/plugin-codecall';",
      "import { Interpreter } from '@enclave-vm/core';",
      'export const plugin = CodeCallPlugin.init({});',
      'export const interpreter = new Interpreter({ maxSteps: 10 });',
      '',
    ].join('\n');

    expect(transform(before).report.changedFiles).toEqual([]);
  });
});
