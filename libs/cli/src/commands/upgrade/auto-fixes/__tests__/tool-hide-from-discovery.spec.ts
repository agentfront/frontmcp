import { toolHideFromDiscovery } from '../tool-hide-from-discovery';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/tools.ts';

function transform(source: string) {
  const { files, report } = runOnFiles(toolHideFromDiscovery, { [FILE]: source });
  return { output: files[FILE], report };
}

describe('tool-hide-from-discovery automatic fix (BC2-181)', () => {
  it("rewrites hideFromDiscovery: true to visibility: 'hidden' in @Tool and tool()", () => {
    const before = [
      "import { Tool, ToolContext, tool } from '@frontmcp/sdk';",
      '',
      '@Tool({',
      "  name: 'admin_reset',",
      '  inputSchema: {},',
      '  hideFromDiscovery: true,',
      '})',
      'export class AdminReset extends ToolContext {}',
      '',
      'export const ping = tool({ name: "ping", inputSchema: {}, hideFromDiscovery: true })(() => "pong");',
      '',
    ].join('\n');
    const after = [
      "import { Tool, ToolContext, tool } from '@frontmcp/sdk';",
      '',
      '@Tool({',
      "  name: 'admin_reset',",
      '  inputSchema: {},',
      "  visibility: 'hidden',",
      '})',
      'export class AdminReset extends ToolContext {}',
      '',
      'export const ping = tool({ name: "ping", inputSchema: {}, visibility: "hidden" })(() => "pong");',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('deletes hideFromDiscovery: false, and one beside a visibility, which wins', () => {
    const before = [
      "import { Tool } from '@frontmcp/sdk';",
      "@Tool({ name: 'a', inputSchema: {}, hideFromDiscovery: false })",
      'class A {}',
      "@Tool({ name: 'b', inputSchema: {}, visibility: 'internal', hideFromDiscovery: true })",
      'class B {}',
      '',
    ].join('\n');
    const after = [
      "import { Tool } from '@frontmcp/sdk';",
      "@Tool({ name: 'a', inputSchema: {} })",
      'class A {}',
      "@Tool({ name: 'b', inputSchema: {}, visibility: 'internal' })",
      'class B {}',
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('notes a value it cannot read, and leaves skills, jobs and other objects alone', () => {
    const before = [
      "import { Skill, Tool } from '@frontmcp/sdk';",
      "@Tool({ name: 'a', inputSchema: {}, hideFromDiscovery: process.env.HIDE === '1' })",
      'class A {}',
      "@Skill({ name: 's', instructions: 'x', hideFromDiscovery: true })",
      'class S {}',
      'export const meta = { hideFromDiscovery: true };',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(before);
    expect(report.notes).toEqual([
      { file: FILE, line: 2, message: "set visibility: 'hidden' where hideFromDiscovery is true" },
    ]);
  });
});
