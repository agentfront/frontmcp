/**
 * React TSX/JSX Transpiler
 *
 * Uses esbuild to transpile React source files (TSX/JSX) into browser-ready
 * ES module code with React.createElement calls. No React dependency needed
 * at transpilation time — only syntax transformation.
 *
 * @packageDocumentation
 */

import type { BuildOptions, BuildResult, TransformOptions } from 'esbuild';

import type { FileBundleOptions } from '../types/ui-config';
import { isFrontmcpUiResolvable } from './ui-availability';

/**
 * Load esbuild, an optional peer dependency, on demand.
 *
 * It is required lazily (never imported) so browser builds and servers without
 * `.tsx` widgets don't need it. When it isn't installed, throw an error naming
 * the widget and saying how to install it; any other load failure (a broken
 * platform binary, a missing `@esbuild/*` package) is rethrown unchanged.
 *
 * @param filename - The widget file being built, named in the error
 */
function loadEsbuild(filename: string | undefined): typeof import('esbuild') {
  try {
    return require('esbuild') as typeof import('esbuild');
  } catch (err) {
    if (!isMissingEsbuild(err)) throw err;
    const subject = filename ? `FileSource widget "${filename}"` : 'A FileSource widget';
    throw new Error(
      `${subject} needs esbuild, which is not installed. ` +
        `@frontmcp/uipack loads esbuild on demand to bundle FileSource widgets (.tsx/.jsx) when the server starts, ` +
        `or when the tool is called if its widget is rendered for each call, ` +
        `so it must be installed where the server runs: \`npm install esbuild\` ` +
        `(in "dependencies", not "devDependencies"). ` +
        `Projects created with \`frontmcp create\` already get it through the \`frontmcp\` package.`,
      { cause: err },
    );
  }
}

/** Whether `err` is Node's "Cannot find module 'esbuild'" (not a module esbuild itself failed to load). */
function isMissingEsbuild(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    (err as NodeJS.ErrnoException).code === 'MODULE_NOT_FOUND' && /Cannot find module ['"]esbuild['"]/.test(err.message)
  );
}

/**
 * Transpile React TSX/JSX source code into browser-ready ES module code.
 *
 * Converts JSX syntax to React.createElement calls and strips TypeScript types.
 * The output is suitable for embedding as an inline `<script type="module">`.
 *
 * @param source - Raw TSX/JSX source code
 * @param filename - Optional filename hint for loader detection (e.g. 'component.tsx')
 * @returns Transpiled JavaScript source code (ESM format)
 */
export function transpileReactSource(source: string, filename?: string): string {
  // Lazy-require esbuild to avoid import errors in browser builds
  const esbuild = loadEsbuild(filename);

  const loader: TransformOptions['loader'] = filename?.endsWith('.tsx') ? 'tsx' : 'jsx';

  const result = esbuild.transformSync(source, {
    loader,
    jsx: 'transform',
    jsxFactory: 'React.createElement',
    jsxFragment: 'React.Fragment',
    format: 'esm',
    target: 'es2020',
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  return result.code;
}

/**
 * Bundle a FileSource .tsx/.jsx file with esbuild's buildSync.
 *
 * Resolves workspace dependencies (e.g. @frontmcp/ui) from local node_modules,
 * inlines all non-React deps, and appends mount code so the output is a
 * self-contained ES module that only depends on react/react-dom externally.
 *
 * @param source - Raw TSX/JSX source code
 * @param filename - Filename hint for loader detection (e.g. 'widget.tsx')
 * @param resolveDir - Directory for resolving bare imports (typically dirname of the source file)
 * @param componentName - Name of the component to mount (extracted from source)
 * @returns Bundled JavaScript source code
 */
const FIRST_RENDER = `  // Render immediately (component shows loading state until data arrives)
  __render(undefined);
`;

const INJECTED_DATA_RENDER = `  // 2. Try injected data globals (null: the page carries no call's data, e.g. compiled at startup)
  if (__hasData(window.__mcpToolOutput) && window.__mcpToolOutput !== null) { __render(window.__mcpToolOutput); }
`;

/** The first render of a hydrated widget: the props the server rendered it with, from the data the page carries. */
function hydrateFirstRender(componentName: string): string {
  return `  // Hydrate the markup rendered on the server, with the data the page carries
  var __initial = window.__mcpToolOutput !== null ? window.__mcpToolOutput : undefined;
  __reactRoot = hydrateRoot(__root,
    __h(McpBridgeProvider, null,
      __h(${componentName}, { output: __hasData(__initial) ? __initial : null, input: window.__mcpToolInput, loading: !__hasData(__initial) })
    )
  );
`;
}

/** esbuild options for a build that ships its bundle inside another one, and says which files it took in. */
function shippedBuildOptions(resolveDir: string) {
  return { metafile: true, absWorkingDir: resolveDir };
}

const SERVER_ENTRY = 'widget-server-entry.jsx';

/** The files `input` can mean: esbuild keeps the suffix of an import such as `./notes.txt?raw` in the name. */
function filesNamedBy(input: string, resolveDir: string): string[] {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const withoutSuffix = [...input.matchAll(/[?#]/g)].map(({ index }) => input.slice(0, index));
  const paths = [input, ...withoutSuffix].map((name) => path.resolve(resolveDir, name));
  const files = paths.filter((file) => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (files.length > 0) return files;
  // The module that a data URL holds, as esbuild names it
  return input.startsWith('<data:') ? [] : [paths[0]];
}

/** The absolute paths of the files such a build took in. */
function sourcesOf(result: BuildResult, resolveDir: string): string[] | undefined {
  if (!result.metafile) return undefined;
  return Object.keys(result.metafile.inputs)
    .filter((input) => input !== SERVER_ENTRY && !input.startsWith('(disabled):'))
    .flatMap((input) => filesNamedBy(input, resolveDir));
}

/**
 * Options for `bundleFileSource`.
 */
export interface BundleFileSourceOptions {
  /**
   * When true, `react` / `react-dom` / `react-dom/client` and the JSX runtime
   * subpaths are bundled into the output instead of being declared external.
   *
   * Used by `resourceMode: 'inline'` to produce a truly self-contained widget
   * that runs in hosts that block external script execution (e.g. Claude
   * Desktop / claude.ai — see issue #454). Default `false` keeps the original
   * behavior where React is loaded from the CDN via an import map.
   */
  bundleReact?: boolean;
  /**
   * `ui.hydrate`: the page's `#root` holds the widget rendered on the server, so the mount hydrates
   * it with `hydrateRoot` and the data the page carries, instead of rendering into an empty root.
   */
  hydrate?: boolean;
  /** For a build that ships the bundle inside another one: say in `sources` which files it is from. */
  shipped?: boolean;
  /** `ui.fileBundleOptions`. */
  bundleOptions?: FileBundleOptions;
}

export function bundleFileSource(
  source: string,
  filename: string,
  resolveDir: string,
  componentName: string,
  options: BundleFileSourceOptions = {},
): { code: string; sources?: string[] } {
  // Preflight: @frontmcp/ui must be installed in the consuming project, because the
  // auto-generated mount below imports `McpBridgeProvider` from `@frontmcp/ui/react`
  // and esbuild leaves that import unresolved otherwise. Surface a specific error
  // here so consumers don't get a cryptic esbuild "Could not resolve" wrapped in
  // monorepo-flavored advice (issue #443).
  if (!isFrontmcpUiResolvable(resolveDir, process.cwd())) {
    throw new Error(
      `FileSource widget "${filename}" requires the @frontmcp/ui package, which provides ` +
        `the React bridge mount that's injected at bundle time. ` +
        `Install it (e.g. \`npm install @frontmcp/ui\` or \`yarn add @frontmcp/ui\`) and try again.`,
    );
  }

  const esbuild = loadEsbuild(filename);
  const hydrate = options.hydrate === true;
  const { minify = true, sourceMaps = false, target = 'es2020' } = options.bundleOptions ?? {};

  const mountCode = `
// --- Auto-generated mount ---
import { createElement as __h } from 'react';
import { ${hydrate ? 'hydrateRoot' : 'createRoot'} } from 'react-dom/client';
import { McpBridgeProvider } from '@frontmcp/ui/react';
var __root = document.getElementById('root');
if (__root) {
  var __reactRoot${hydrate ? '' : ' = createRoot(__root)'};
  function __hasData(v) { return v !== undefined; }
  function __render(output) {
    __reactRoot.render(
      __h(McpBridgeProvider, null,
        __h(${componentName}, { output: output !== undefined ? output : null, input: window.__mcpToolInput, loading: !__hasData(output) })
      )
    );
  }
${hydrate ? hydrateFirstRender(componentName) : FIRST_RENDER}  // 1. Try OpenAI SDK (toolOutput set synchronously or after load)
  if (typeof window !== 'undefined') {
    if (!window.openai) window.openai = {};
    var __cur = window.openai.toolOutput;
    if (__hasData(__cur)) { __render(__cur); }
    Object.defineProperty(window.openai, 'toolOutput', {
      get: function() { return __cur; },
      set: function(v) { __cur = v; __render(v); },
      configurable: true, enumerable: true
    });
  }
${hydrate ? '' : INJECTED_DATA_RENDER}  // 3. Listen for bridge tool-result (ext-apps / MCP Inspector)
  var __bridge = window.FrontMcpBridge;
  if (__bridge && typeof __bridge.onToolResult === 'function') {
    __bridge.onToolResult(function(data) { __render(data); });
  } else {
    // 4. Fallback: listen for tool:result CustomEvent (standalone / MCP Inspector)
    window.addEventListener('tool:result', function(e) {
      var d = e.detail;
      if (d) __render(d.structuredContent !== undefined ? d.structuredContent : d.content !== undefined ? d.content : d);
    });
  }
}`;

  const loader: BuildOptions['loader'] = {
    '.tsx': 'tsx',
    '.jsx': 'jsx',
  };
  const stdinLoader = filename.endsWith('.tsx') ? 'tsx' : 'jsx';

  // Resolve @frontmcp/ui subpaths from local ESM dist when available.
  // This ensures the widget uses the local build instead of the published esm.sh version.
  // Uses runtime resolution from node_modules to avoid build-time circular deps.
  const alias: Record<string, string> = {};
  try {
    const nodePath = require('path') as typeof import('path');
    const nodeFs = require('fs') as typeof import('fs');
    // Look for @frontmcp/ui in node_modules (symlinked in monorepo)
    const candidates = [
      nodePath.join(process.cwd(), 'node_modules', '@frontmcp', 'ui', 'dist', 'esm'),
      nodePath.join(resolveDir, 'node_modules', '@frontmcp', 'ui', 'dist', 'esm'),
    ];
    for (const uiEsmBase of candidates) {
      if (!nodeFs.existsSync(uiEsmBase)) continue;
      const subpaths = ['components', 'react', 'theme', 'bridge', 'runtime'];
      for (const sub of subpaths) {
        const mjs = nodePath.join(uiEsmBase, sub, 'index.mjs');
        if (nodeFs.existsSync(mjs)) alias[`@frontmcp/ui/${sub}`] = mjs;
      }
      if (Object.keys(alias).length > 0) break;
    }
  } catch {
    // fs/path not available or @frontmcp/ui not found — aliases stay empty.
  }

  try {
    const result = esbuild.buildSync({
      stdin: {
        contents: source + '\n' + mountCode,
        loader: stdinLoader,
        resolveDir,
        sourcefile: filename,
      },
      bundle: true,
      write: false,
      format: 'esm',
      target,
      minify,
      sourcemap: sourceMaps ? 'inline' : false,
      jsx: 'automatic',
      // When `bundleReact` is set (resourceMode: 'inline'), React itself is
      // bundled — required for hosts that block external script execution
      // such as Claude (#454). Otherwise React stays external and is loaded
      // via the import map emitted by the renderer.
      external: options.bundleReact ? [] : ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
      alias,
      define: { 'process.env.NODE_ENV': '"production"' },
      platform: 'browser',
      treeShaking: true,
      ...(options.shipped ? shippedBuildOptions(resolveDir) : {}),
      logLevel: 'warning',
      loader,
    });

    return { code: result.outputFiles[0].text, sources: sourcesOf(result, resolveDir) };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to bundle FileSource "${filename}": ${message}. ` +
        `If the error mentions @frontmcp/ui or @frontmcp/uipack, ensure both packages are installed in the consuming project.`,
      { cause: err },
    );
  }
}

/**
 * Bundle a FileSource `.tsx`/`.jsx` widget for the server, for `ui.hydrate`: one CommonJS module
 * whose `render(props)` returns the widget rendered to HTML inside the `McpBridgeProvider` the page
 * mounts it in. Its packages are bundled, as in the page's bundle; React is left to the widget's
 * project, so the widget and react-dom/server share one copy.
 *
 * @param filePath - The widget's absolute path
 * @param exportName - The component's export, `default` when unset
 * @param shipped - For a build that ships the module inside another bundle: minify it, and say in `sources` its files
 */
export function bundleFileSourceForServer(
  filePath: string,
  exportName: string | undefined,
  shipped = false,
): { code: string; sources?: string[] } {
  const path = require('path') as typeof import('path');
  const resolveDir = path.dirname(filePath);
  if (!isFrontmcpUiResolvable(resolveDir, process.cwd())) {
    throw new Error(
      `FileSource widget "${filePath}" requires the @frontmcp/ui package, whose McpBridgeProvider it renders in. ` +
        `Install it (e.g. \`npm install @frontmcp/ui\`) and try again.`,
    );
  }
  const esbuild = loadEsbuild(filePath);
  const component = JSON.stringify(exportName ?? 'default');
  const entry = `import * as __widget from ${JSON.stringify(`./${path.basename(filePath)}`)};
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { McpBridgeProvider } from '@frontmcp/ui/react';
var Component = __widget[${component}] ?? __widget.default;
export function render(props) {
  return renderToString(createElement(McpBridgeProvider, null, createElement(Component, props)));
}`;

  try {
    const result = esbuild.buildSync({
      stdin: { contents: entry, loader: 'jsx', resolveDir, sourcefile: SERVER_ENTRY },
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'node',
      target: 'node20',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react/*', 'react-dom/*'],
      minify: shipped,
      ...(shipped ? shippedBuildOptions(resolveDir) : {}),
      define: { 'process.env.NODE_ENV': '"production"' },
      logLevel: 'silent',
      loader: { '.tsx': 'tsx', '.jsx': 'jsx' },
    });
    return { code: result.outputFiles[0].text, sources: sourcesOf(result, resolveDir) };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to bundle FileSource "${filePath}" for the server: ${message}`, { cause: err });
  }
}

/**
 * Extract the default export name from transpiled source code.
 *
 * Supports patterns:
 * - `export default function ComponentName`
 * - `export default class ComponentName`
 * - `export default ComponentName;`
 *
 * @param code - Transpiled JavaScript source code
 * @returns The export name, or null if not found
 */
export function extractDefaultExportName(code: string): string | null {
  // export default function NAME / class NAME
  let match = code.match(/export\s+default\s+(?:function|class)\s+(\w+)/);
  if (match) return match[1];

  // export default NAME;
  match = code.match(/export\s+default\s+(\w+)\s*;/);
  if (match) return match[1];

  return null;
}
