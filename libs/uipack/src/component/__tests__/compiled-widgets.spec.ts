/**
 * A widget that a build compiled renders without its file, esbuild or React's packages, and as the page that a call
 * builds from the file.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';

import { prepareRenderOptions } from '../../adapters/render-options';
import { renderToolTemplate } from '../../adapters/template-renderer';
import type { CompiledWidget, CompiledWidgetLookup } from '../compiled-widgets';
import { compileFileSource, resolveUISource } from '../loader';

const COMPILED_WIDGETS = Symbol.for('frontmcp.compiledWidgets');
const WIDGET = `import { label } from './label';

export default function Greeting({ output }: { output: { name: string } | null }) {
  return <p>{label} {output?.name}</p>;
}
`;

function holdWidgets(lookup: CompiledWidgetLookup): void {
  Object.assign(globalThis, { [COMPILED_WIDGETS]: lookup });
}

describe('compiled widgets', () => {
  let dir: string;
  let file: string;
  let cwd: jest.SpiedFunction<typeof process.cwd>;

  beforeAll(() => {
    cwd = jest.spyOn(process, 'cwd').mockReturnValue(resolve(__dirname, '../../../../..'));
    dir = mkdtempSync(join(__dirname, 'compiled-widget-'));
    file = join(dir, 'greeting.widget.tsx');
    writeFileSync(file, WIDGET);
    writeFileSync(join(dir, 'label.ts'), `export const label = 'Hello';`);
  });

  afterEach(() => Reflect.deleteProperty(globalThis, COMPILED_WIDGETS));

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    cwd.mockRestore();
  });

  it.each([true, false])('compiles the page a call builds (React in the page: %s)', (inlineReact) => {
    const forACall = resolveUISource({ file }, { inlineReact });
    const { component, serverCode, sources } = compileFileSource(
      { file },
      { inlineReact, hydrate: false, transformOnly: false },
    );

    expect(component).toEqual({ ...forACall, serverHtml: undefined });
    expect(component.code).toContain('Hello');
    expect(serverCode).toBeUndefined();
    expect(sources).toEqual(expect.arrayContaining([file, join(dir, 'label.ts')]));
  });

  it('builds the page of a call and of a bundle as `ui.fileBundleOptions` says', () => {
    const bundleOptions = { minify: false, sourceMaps: true };
    const forACall = resolveUISource({ file }, { inlineReact: true, bundleOptions });
    const { component } = compileFileSource(
      { file },
      { inlineReact: true, hydrate: false, transformOnly: false, bundleOptions },
    );
    const minified = resolveUISource({ file }, { inlineReact: true });

    for (const { code = '' } of [forACall, component]) {
      expect(code).toContain('function McpBridgeProvider');
      expect(code).toContain('sourceMappingURL=data:application/json;base64,');
      expect(minified.code?.length).toBeLessThan(code.length / 2);
    }
  });

  it('names every file that the server code of a widget is built from', () => {
    const { sources } = compileFileSource({ file }, { inlineReact: false, hydrate: true, transformOnly: false });

    expect(sources).toEqual(expect.arrayContaining([file, join(dir, 'label.ts')]));
    expect(sources?.every((source) => existsSync(source))).toBe(true);
  });

  it('names the file of an import with a suffix', () => {
    const widget = join(dir, 'suffix.widget.tsx');
    writeFileSync(join(dir, 'names.json'), '{"name":"Ada"}');
    writeFileSync(widget, `import value from './names.json?raw/../x';\nexport default () => <p>{value.name}</p>;`);

    const { sources } = compileFileSource(
      { file: widget },
      { inlineReact: false, hydrate: false, transformOnly: false },
    );

    expect(sources).toContain(join(dir, 'names.json'));
    expect(sources?.filter((source) => !existsSync(source))).toEqual([]);
  });

  it('names no file for a module that a data URL holds, and names a file that is called like one', () => {
    const file = join(dir, 'inline-module.tsx');
    writeFileSync(join(dir, 'data:notes.ts'), 'export default 2;');
    writeFileSync(
      file,
      `import one from 'data:text/javascript,export default 1';
import two from './data:notes.ts';
export default function Sum() { return <p>{one + two}</p>; }`,
    );

    const { sources } = compileFileSource({ file }, { inlineReact: false, hydrate: false, transformOnly: false });

    expect(sources).toContain(join(dir, 'data:notes.ts'));
    expect(sources?.filter((source) => !existsSync(source))).toEqual([]);
  });

  it('names no folder of the machine in the page or in the server code', () => {
    const { component, serverCode } = compileFileSource(
      { file },
      { inlineReact: false, hydrate: true, transformOnly: false },
    );

    expect(serverCode).toContain('Hello');
    expect(`${component.code}${serverCode}`).not.toContain('compiled-widget-');
  });

  it('asks the bundle for the widget and its build, and never reads the file', () => {
    const asked: unknown[] = [];
    const compiled: CompiledWidget = {
      component: {
        mode: 'module',
        code: `import { createElement } from 'react'; console.log('compiled');`,
        imports: ['react'],
        exportName: 'Greeting',
        meta: { mcpAware: true, renderer: 'react' },
        peerDependencies: ['react', 'react-dom'],
        bundled: true,
      },
      renderOnServer: (props) => `<p>${JSON.stringify(props)}</p>`,
    };
    holdWidgets((source, build) => (asked.push({ source, build }), compiled));
    const template = { file: '/frontmcp-project/src/greeting.widget.tsx' };

    const { html } = renderToolTemplate({
      toolName: 'greet',
      input: { polite: true },
      output: { name: 'Ada' },
      template,
      resourceMode: 'inline',
      hydrate: true,
      csp: { connectDomains: ['https://api.example.com'] },
    });

    expect(asked).toEqual([{ source: template, build: { inlineReact: true, hydrate: true, transformOnly: false } }]);
    expect(html).toContain(`console.log('compiled');`);
    expect(html).toContain(
      '<div id="root"><p>{"input":{"polite":true},"output":{"name":"Ada"},"loading":false}</p></div>',
    );
    expect(html).toContain('https://api.example.com');
  });

  it('gives the page the Content-Security-Policy that it has when a call builds it', () => {
    const page = () =>
      renderToolTemplate({
        toolName: 'greet',
        input: {},
        output: { name: 'Ada' },
        template: { file },
        csp: { connectDomains: ['https://api.example.com'], resourceDomains: ['https://img.example.com'] },
      }).html;
    const policyOf = (html: string) => /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
    const forACall = policyOf(page());
    holdWidgets((source, build) => compileFileSource(source, build));

    expect(forACall).toContain('https://img.example.com');
    expect(policyOf(page())).toBe(forACall);
  });

  it('passes on why the bundle does not hold a widget', () => {
    holdWidgets(() => {
      throw new Error('not in this bundle');
    });

    expect(() => resolveUISource({ file })).toThrow('not in this bundle');
  });

  it('compiles a page that is only transformed, such as a sign-in page, to the code a request gets', () => {
    const forARequest = resolveUISource({ file }, { transformOnly: true });
    const { component, serverCode, sources } = compileFileSource(
      { file },
      { inlineReact: false, hydrate: false, transformOnly: true },
    );

    expect(component).toEqual(forARequest);
    expect(component.code).toContain(`from "./label"`);
    expect(component.code).not.toContain('Hello');
    expect([serverCode, sources]).toEqual([undefined, undefined]);
  });

  it('asks the bundle for a page that is only transformed', () => {
    const asked: unknown[] = [];
    holdWidgets((source, build) => {
      asked.push(build);
      throw new Error('not in this bundle');
    });

    expect(() => resolveUISource({ file }, { transformOnly: true })).toThrow('not in this bundle');
    expect(asked).toEqual([{ inlineReact: false, hydrate: false, transformOnly: true }]);
  });

  it("does not load React's packages for a hydrated widget the bundle holds", async () => {
    cwd.mockReturnValueOnce('/no-project').mockReturnValueOnce('/no-project').mockReturnValueOnce('/no-project');
    holdWidgets(() => ({}) as CompiledWidget);

    await expect(prepareRenderOptions({ file }, { hydrate: true })).resolves.toBeUndefined();
  });
});
