/**
 * Transpiler Tests
 *
 * Tests for transpileReactSource(), bundleFileSource(), and extractDefaultExportName().
 */

import { extractDefaultExportName, transpileReactSource } from '../transpiler';

describe('transpileReactSource', () => {
  it('should transpile TSX to React.createElement calls', () => {
    const source = `
import React from 'react';
export default function Hello() {
  return <div>Hello World</div>;
}`;
    const result = transpileReactSource(source, 'component.tsx');

    expect(result).toContain('React.createElement');
    expect(result).not.toContain('jsx-runtime');
    expect(result).not.toContain('jsxDEV');
  });

  it('should transpile JSX similarly', () => {
    const source = `
import React from 'react';
export default function Hello() {
  return <span>Hi</span>;
}`;
    const result = transpileReactSource(source, 'component.jsx');

    expect(result).toContain('React.createElement');
    expect(result).not.toContain('jsx-runtime');
  });

  it('should strip TypeScript type annotations', () => {
    const source = `
import React from 'react';
interface Props {
  name: string;
  count: number;
}
export default function Hello(props: Props) {
  return <div>{props.name}</div>;
}`;
    const result = transpileReactSource(source, 'component.tsx');

    expect(result).not.toContain('interface Props');
    expect(result).not.toContain(': string');
    expect(result).not.toContain(': number');
    expect(result).toContain('React.createElement');
  });

  it('should replace process.env.NODE_ENV with "production"', () => {
    const source = `
import React from 'react';
const mode = process.env.NODE_ENV;
export default function App() {
  return <div>{mode}</div>;
}`;
    const result = transpileReactSource(source, 'component.tsx');

    expect(result).toContain('"production"');
    expect(result).not.toContain('process.env.NODE_ENV');
  });

  it('should default to jsx loader when no filename provided', () => {
    const source = `
import React from 'react';
export default function App() {
  return <div>Default loader</div>;
}`;
    const result = transpileReactSource(source);

    expect(result).toContain('React.createElement');
  });

  it('should handle React.Fragment via JSX', () => {
    const source = `
import React from 'react';
export default function App() {
  return <><span>A</span><span>B</span></>;
}`;
    const result = transpileReactSource(source, 'component.tsx');

    expect(result).toContain('React.Fragment');
  });
});

describe('extractDefaultExportName', () => {
  it('should extract from export default function declaration', () => {
    const code = `export default function EmployeeDirectory() {`;
    expect(extractDefaultExportName(code)).toBe('EmployeeDirectory');
  });

  it('should extract from export default class declaration', () => {
    const code = `export default class MyWidget {`;
    expect(extractDefaultExportName(code)).toBe('MyWidget');
  });

  it('should extract from export default identifier', () => {
    const code = `const Foo = () => {};\nexport default Foo;`;
    expect(extractDefaultExportName(code)).toBe('Foo');
  });

  it('should return null when no default export exists', () => {
    const code = `export function helper() {}`;
    expect(extractDefaultExportName(code)).toBeNull();
  });

  it('should return null for anonymous default export', () => {
    const code = `export default () => {};`;
    expect(extractDefaultExportName(code)).toBeNull();
  });
});

describe('bundleFileSource', () => {
  const mockBuildSync = jest.fn();

  beforeEach(() => {
    jest.resetModules();
    mockBuildSync.mockReset();
    mockBuildSync.mockReturnValue({
      outputFiles: [
        {
          text: `import React from "react";\nimport { createRoot } from "react-dom/client";\nvar Widget = () => React.createElement("div", null, "hello");\ncreateRoot(document.getElementById("root")).render(React.createElement(Widget));`,
        },
      ],
    });

    jest.doMock('esbuild', () => ({
      buildSync: mockBuildSync,
      transformSync: jest.fn(),
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should call esbuild.buildSync with bundle: true', () => {
    // Re-import to pick up mocked esbuild
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget');

    expect(mockBuildSync).toHaveBeenCalledTimes(1);
    const opts = mockBuildSync.mock.calls[0][0];
    expect(opts.bundle).toBe(true);
  });

  it('should mark react and react-dom as external by default', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget');

    const opts = mockBuildSync.mock.calls[0][0];
    expect(opts.external).toEqual(['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime']);
  });

  it('drops react/react-dom from externals when bundleReact is true (#454)', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget', { bundleReact: true });

    const opts = mockBuildSync.mock.calls[0][0];
    expect(opts.external).toEqual([]);
  });

  it('should set platform to browser', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget');

    const opts = mockBuildSync.mock.calls[0][0];
    expect(opts.platform).toBe('browser');
  });

  it('should enable tree shaking', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget');

    const opts = mockBuildSync.mock.calls[0][0];
    expect(opts.treeShaking).toBe(true);
  });

  it('minifies the page by default, without a source map', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget');

    expect(mockBuildSync.mock.calls[0][0]).toMatchObject({ minify: true, sourcemap: false, target: 'es2020' });
  });

  it('builds the page as `ui.fileBundleOptions` says', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    const bundleOptions = { minify: false, sourceMaps: true, target: 'es2022' };
    bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget', { bundleOptions });

    expect(mockBuildSync.mock.calls[0][0]).toMatchObject({ minify: false, sourcemap: 'inline', target: 'es2022' });
  });

  it('should append mount code with the component name', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.tsx', '/app/src', 'MyComponent');

    const opts = mockBuildSync.mock.calls[0][0];
    const contents = opts.stdin.contents;
    expect(contents).toContain('McpBridgeProvider');
    expect(contents).toContain('createRoot');
    expect(contents).toContain('MyComponent');
  });

  it('should use tsx loader for .tsx files', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget');

    const opts = mockBuildSync.mock.calls[0][0];
    expect(opts.stdin.loader).toBe('tsx');
  });

  it('should use jsx loader for .jsx files', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.jsx', '/app/src', 'Widget');

    const opts = mockBuildSync.mock.calls[0][0];
    expect(opts.stdin.loader).toBe('jsx');
  });

  it('should set resolveDir from the provided directory', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.tsx', '/my/project/src', 'Widget');

    const opts = mockBuildSync.mock.calls[0][0];
    expect(opts.stdin.resolveDir).toBe('/my/project/src');
  });

  it('should return the bundled code', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    const result = bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget');

    expect(result.code).toContain('Widget');
    expect(result.code).toContain('createRoot');
  });

  it('should wrap esbuild errors with a helpful message', () => {
    mockBuildSync.mockImplementation(() => {
      throw new Error('Could not resolve "@frontmcp/ui/components"');
    });

    const { bundleFileSource: bundle } = require('../transpiler');

    expect(() => bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget')).toThrow(
      /Failed to bundle FileSource "widget\.tsx"/,
    );
    expect(() => bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget')).toThrow(
      /ensure both packages are installed in the consuming project/,
    );
  });

  it('should throw a specific error when @frontmcp/ui is not installed (#443)', () => {
    jest.doMock('../ui-availability', () => ({
      isFrontmcpUiResolvable: () => false,
    }));
    try {
      const { bundleFileSource: bundle } = require('../transpiler');

      expect(() => bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget')).toThrow(
        /requires the @frontmcp\/ui package/,
      );
      expect(() => bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget')).toThrow(
        /npm install @frontmcp\/ui|yarn add @frontmcp\/ui/,
      );
    } finally {
      jest.dontMock('../ui-availability');
    }
  });

  describe('when esbuild is not installed (#649)', () => {
    function hideEsbuild(error: Error & { code?: string }) {
      jest.doMock('esbuild', () => {
        throw error;
      });
    }
    const missing = () => Object.assign(new Error("Cannot find module 'esbuild'"), { code: 'MODULE_NOT_FOUND' });

    it('bundleFileSource names the widget and says to install esbuild as a runtime dependency', () => {
      hideEsbuild(missing());
      const { bundleFileSource: bundle } = require('../transpiler');

      let message = '';
      try {
        bundle('const x = 1;', '/app/src/tools/queue.widget.tsx', '/app/src/tools', 'Widget');
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toContain('"/app/src/tools/queue.widget.tsx"');
      expect(message).toMatch(/@frontmcp\/uipack loads esbuild on demand to bundle FileSource widgets/);
      expect(message).toMatch(/when the server starts, or when the tool is called if its widget is rendered/);
      expect(message).toMatch(/npm install esbuild/);
      expect(message).toMatch(/"dependencies", not "devDependencies"/);
      expect(message).toMatch(/frontmcp create/);
      expect(mockBuildSync).not.toHaveBeenCalled();
    });

    it('transpileReactSource gives the same guidance', () => {
      hideEsbuild(missing());
      const { transpileReactSource: transpile } = require('../transpiler');

      expect(() => transpile('export default () => null;', 'login.tsx')).toThrow(
        /FileSource widget "login\.tsx" needs esbuild/,
      );
    });

    it('rethrows other esbuild load errors unchanged', () => {
      const broken = Object.assign(new Error('esbuild binary is for the wrong platform'), {
        code: 'ERR_DLOPEN_FAILED',
      });
      hideEsbuild(broken);
      const { bundleFileSource: bundle } = require('../transpiler');

      expect(() => bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget')).toThrow(broken);
    });

    it('rethrows MODULE_NOT_FOUND for a module other than esbuild unchanged', () => {
      const nested = Object.assign(new Error("Cannot find module '@esbuild/darwin-arm64'"), {
        code: 'MODULE_NOT_FOUND',
      });
      hideEsbuild(nested);
      const { bundleFileSource: bundle } = require('../transpiler');

      expect(() => bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget')).toThrow(nested);
    });
  });

  it('should use write: false and format: esm', () => {
    const { bundleFileSource: bundle } = require('../transpiler');

    bundle('const x = 1;', 'widget.tsx', '/app/src', 'Widget');

    const opts = mockBuildSync.mock.calls[0][0];
    expect(opts.write).toBe(false);
    expect(opts.format).toBe('esm');
  });

  describe('auto-generated mount: initial data (#681)', () => {
    type Element = { type: unknown; props: Record<string, unknown> | null; children: Element[] };
    const Provider = 'McpBridgeProvider';
    const Component = 'Widget';

    /** Run the mount the bundler appends, with React and the DOM stubbed, and return what it rendered. */
    function runMount(win: Record<string, unknown>): Array<Record<string, unknown>> {
      const { bundleFileSource: bundle } = require('../transpiler');
      bundle('const x = 1;', 'widget.tsx', '/app/src', Component);
      const contents: string = mockBuildSync.mock.calls[0][0].stdin.contents;
      const mount = contents
        .slice(contents.indexOf('// --- Auto-generated mount ---'))
        .split('\n')
        .filter((line) => !line.startsWith('import '))
        .join('\n');

      const renders: Array<Record<string, unknown>> = [];
      const h = (type: unknown, props: Record<string, unknown> | null, ...children: Element[]): Element => ({
        type,
        props,
        children,
      });
      const createRoot = () => ({
        render: (element: Element) => renders.push(element.children[0].props ?? {}),
      });
      const doc = { getElementById: () => ({}) };
      const fakeWindow = { addEventListener: () => undefined, ...win };
      new Function('__h', 'createRoot', Provider, Component, 'window', 'document', mount)(
        h,
        createRoot,
        Provider,
        Component,
        fakeWindow,
        doc,
      );
      return renders;
    }

    it('renders the OpenAI toolOutput present at load when the page carries no data', () => {
      const renders = runMount({
        openai: { toolOutput: { temp: 18 } },
        __mcpToolInput: null,
        __mcpToolOutput: null,
      });

      expect(renders[renders.length - 1]).toEqual(expect.objectContaining({ output: { temp: 18 }, loading: false }));
    });

    it('stays loading when neither the page nor the host has data yet', () => {
      const renders = runMount({ __mcpToolOutput: null });

      expect(renders).toHaveLength(1);
      expect(renders[0]).toEqual(expect.objectContaining({ output: null, loading: true }));
    });

    it('renders the data a per-call page carries', () => {
      const renders = runMount({ __mcpToolOutput: { temp: 21 } });

      expect(renders[renders.length - 1]).toEqual(expect.objectContaining({ output: { temp: 21 }, loading: false }));
    });
  });
});
