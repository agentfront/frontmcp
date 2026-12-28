/** A bundle that holds a server's widgets finds each one by its path and its build, or says that it is missing. */
import { bundledPath, bundledWidgetKey, registerBundledFiles } from '../bundled-files';

const ROOT = '/frontmcp-project';
const COMPILED_WIDGETS = Symbol.for('frontmcp.compiledWidgets');

describe('the paths and keys of a bundle', () => {
  it.each([
    ['src/a.widget.tsx', '/frontmcp-project/src/a.widget.tsx'],
    ['./src/../a.widget.tsx', '/frontmcp-project/a.widget.tsx'],
    ['/frontmcp-project/src/a.widget.tsx', '/frontmcp-project/src/a.widget.tsx'],
    ['/elsewhere//a.widget.tsx', '/elsewhere/a.widget.tsx'],
    ['../../a.widget.tsx', '/a.widget.tsx'],
  ])('reads %s as %s', (path, expected) => {
    expect(bundledPath(ROOT, path)).toBe(expected);
  });

  it('gives one widget one key, however its path is written, and each export and build its own', () => {
    const build = { inlineReact: false, hydrate: false };
    const keyOf = (source: { file: string; exportName?: string }, changes = {}) =>
      bundledWidgetKey(ROOT, source, { ...build, ...changes });
    const key = keyOf({ file: './src/a.widget.tsx' });

    expect(keyOf({ file: '/frontmcp-project/src/a.widget.tsx', exportName: 'default' })).toBe(key);
    expect(
      new Set([
        key,
        keyOf({ file: 'src/b.widget.tsx' }),
        keyOf({ file: 'src/a.widget.tsx', exportName: 'Named' }),
        keyOf({ file: 'src/a.widget.tsx' }, { inlineReact: true }),
        keyOf({ file: 'src/a.widget.tsx' }, { hydrate: true }),
      ]).size,
    ).toBe(5);
  });
});

describe('the widgets of a bundle', () => {
  afterEach(() => Reflect.deleteProperty(globalThis, COMPILED_WIDGETS));

  const component = { mode: 'module' as const, code: 'export {}', exportName: 'A', meta: {}, peerDependencies: [] };
  const build = { inlineReact: true, hydrate: false };

  function lookup() {
    const widget = { component: component as never };
    registerBundledFiles({
      root: ROOT,
      widgets: { [bundledWidgetKey(ROOT, { file: 'src/a.widget.tsx' }, build)]: widget },
    });
    const find = Reflect.get(globalThis, COMPILED_WIDGETS) as (source: object, build: object) => unknown;
    return { find, widget };
  }

  it('finds a widget by its path', () => {
    const { find, widget } = lookup();
    expect(find({ file: '/frontmcp-project/src/a.widget.tsx' }, build)).toBe(widget);
  });

  it.each([
    ['another folder', { file: '/frontmcp-project/a.widget.tsx' }, build],
    ['another export', { file: 'src/a.widget.tsx', exportName: 'B' }, build],
    ['a build it does not hold', { file: 'src/a.widget.tsx' }, { inlineReact: false, hydrate: false }],
  ])('names the widget it does not hold: %s', (_case, source, asked) => {
    expect(() => lookup().find(source, asked)).toThrow(
      `The FileSource widget "${source.file}" is not in this bundle. \`frontmcp build\` compiles the widgets`,
    );
  });
});
