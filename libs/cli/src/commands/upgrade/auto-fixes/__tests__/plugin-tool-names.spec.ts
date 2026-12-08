import { pluginToolNames, RENAMED_PLUGIN_TOOLS } from '../plugin-tool-names';
import { runOnFiles } from './memory-project';

const FILE = '/project/e2e/codecall.e2e.spec.ts';

function transform(source: string, file = FILE) {
  const { files, report } = runOnFiles(pluginToolNames, { [file]: source });
  return { output: files[file], report };
}

describe('plugin-tool-names automatic fix (BC2-056)', () => {
  it('renames every CodeCall and dashboard tool, keeping the quotes', () => {
    const before = [
      "await mcp.tools.call('codecall:execute', { script });",
      'await client.callTool({ name: "codecall:search", arguments: { query } });',
      'const resume = `codecall:resume`;',
      "const allowed = ['dashboard:graph', 'dashboard:list-tools', 'dashboard:list-resources'];",
      '',
    ].join('\n');
    const after = [
      "await mcp.tools.call('codecall.execute', { script });",
      'await client.callTool({ name: "codecall.search", arguments: { query } });',
      'const resume = `codecall.resume`;',
      "const allowed = ['dashboard.graph', 'dashboard.list-tools', 'dashboard.list-resources'];",
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(after);
    expect(report.changedFiles).toEqual([FILE]);
    expect(report.notes).toEqual([]);
  });

  it('knows the fourteen tools CodeCall and the dashboard renamed', () => {
    expect([...RENAMED_PLUGIN_TOOLS.values()]).toEqual([
      'codecall.search',
      'codecall.describe',
      'codecall.execute',
      'codecall.invoke',
      'codecall.searchSkills',
      'codecall.searchKnowledge',
      'codecall.resume',
      'codecall.status',
      'codecall.cancel',
      'codecall.keep',
      'codecall.recall',
      'dashboard.graph',
      'dashboard.list-tools',
      'dashboard.list-resources',
    ]);
  });

  it('renames a literal that spells the colon as an escape', () => {
    const { output, report } = transform(
      'const name = "codecall\\u003aexecute";\nconst other = \'dashboard\\x3agraph\';\n',
    );

    expect(output).toBe('const name = "codecall.execute";\nconst other = \'dashboard.graph\';\n');
    expect(report.changedFiles).toEqual([FILE]);
  });

  it('lists searchSkills and searchKnowledge by their whole names in a longer string', () => {
    const { report } = transform("const prompt = 'Use codecall:searchSkills, then codecall:searchKnowledge';\n");

    expect(report.notes.map((note) => note.line)).toEqual([1]);
  });

  it('rewrites JavaScript files too', () => {
    const file = '/project/scripts/run.mjs';
    const { output } = transform("await client.callTool({ name: 'codecall:invoke' });\n", file);

    expect(output).toBe("await client.callTool({ name: 'codecall.invoke' });\n");
  });

  it('lists a longer string or template that names a tool, and leaves it alone', () => {
    const source = [
      "const prompt = 'Find tools with codecall:search first';",
      'const hint = `then codecall:execute ${script}`;',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.changedFiles).toEqual([]);
    expect(report.notes.map((note) => note.line)).toEqual([1, 2]);
  });

  it('leaves audit events, provider names, other tools and comments alone', () => {
    const source = [
      "logger.info('codecall:search:performed');",
      "const provider = { name: 'codecall:config' };",
      "await mcp.tools.call('billing:refund', {});",
      "const label = 'dashboard:graph-data';",
      '// codecall:execute runs the script',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.changedFiles).toEqual([]);
    expect(report.notes).toEqual([]);
  });
});
