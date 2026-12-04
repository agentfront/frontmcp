import { servingModeHybrid } from '../serving-mode-hybrid';
import { runOnFiles } from './memory-project';

const FILE = '/project/src/status.tool.ts';

function transform(source: string, file = FILE) {
  const { files, report } = runOnFiles(servingModeHybrid, { [file]: source });
  return { output: files[file], report };
}

describe('serving-mode-hybrid automatic fix (BC2-043)', () => {
  it("rewrites a tool's servingMode: 'hybrid' to 'static'", () => {
    const before = [
      "import { Tool } from '@frontmcp/sdk';",
      '',
      '@Tool({',
      "  name: 'status',",
      "  ui: { template: Status, servingMode: 'hybrid' },",
      '})',
      'export class StatusTool {}',
      '',
    ].join('\n');

    const { output, report } = transform(before);

    expect(output).toBe(before.replace("servingMode: 'hybrid'", "servingMode: 'static'"));
    expect(report.changedFiles).toEqual([FILE]);
    expect(report.notes).toEqual([]);
  });

  it('keeps the quotes and any cast, and covers app and server defaults, quoted keys and assignments', () => {
    const before = [
      '@FrontMcp({ info, apps, ui: { servingMode: "hybrid" } })',
      "@App({ name: 'a', ui: { 'servingMode': `hybrid` } })",
      "const ui = { servingMode: ('hybrid' as WidgetServingMode) };",
      "const other = { servingMode: 'hybrid' satisfies string };",
      "config.ui.servingMode = 'hybrid';",
      '',
    ].join('\n');
    const after = [
      '@FrontMcp({ info, apps, ui: { servingMode: "static" } })',
      "@App({ name: 'a', ui: { 'servingMode': `static` } })",
      "const ui = { servingMode: ('static' as WidgetServingMode) };",
      "const other = { servingMode: 'static' satisfies string };",
      "config.ui.servingMode = 'static';",
      '',
    ].join('\n');

    expect(transform(before).output).toBe(after);
  });

  it('rewrites JavaScript files too', () => {
    const file = '/project/src/server.mjs';
    const { output, report } = transform("export const ui = { servingMode: 'hybrid' };\n", file);

    expect(output).toBe("export const ui = { servingMode: 'static' };\n");
    expect(report.changedFiles).toEqual([file]);
  });

  it("leaves other modes, other keys and other 'hybrid' strings alone", () => {
    const source = [
      "const a = { servingMode: 'static', storage: 'hybrid' };",
      "const b = { servingMode: 'inline', label: 'hybrid' };",
      "const mode = 'hybrid'; // servingMode set elsewhere",
      'const c = { servingMode: `hybrid-${suffix}` };',
      '',
    ].join('\n');

    const { output, report } = transform(source);

    expect(output).toBe(source);
    expect(report.changedFiles).toEqual([]);
  });
});
